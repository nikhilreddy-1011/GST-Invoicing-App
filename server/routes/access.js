import { createHmac, randomBytes } from 'node:crypto';
import { AttemptLimiter } from '../accounts.js';
import { endOtherSessions, endSession, listSessions, sessionUserId, startSession } from '../auth.js';
import { EmailCodes } from '../emailCodes.js';
import { AppError, invalidField } from '../errors.js';
import { isLocalRequest } from '../localRequest.js';
import { PasswordResets, RESET_MINUTES } from '../passwordResets.js';
import { PhoneCodes } from '../phoneCodes.js';
import { SMS_MINUTES } from '../sms.js';
import { hashPassword } from '../passwords.js';
import { loadSampleData } from '../services/sample.js';
import * as v from '../validation.js';
import { normalizePhone } from '../../shared/phone.js';

const HOUR_MS = 60 * 60 * 1000;
// Only for testing on the developer's own computer. See isDevelopment below.
const LOCAL_TEST_CODE = '123456';
// Failed sign ins and sign-up requests from one connection in an hour. Behind a proxy many people
// can share one address, so for sign in this never stops someone who has not failed themselves.
const MAX_PER_CONNECTION = 100;
// Failed sign ins with one and the same password in an hour, over all accounts.
const MAX_PER_PASSWORD = 10;

/** Enough to recognise your own address, without showing all of it. */
const maskEmail = (email) => email.replace(/^(.)[^@]*/, '$1***');

/** Routes that work before signing in: sign in, sign up and a forgotten password. */
export function addPublicRoutes(app, { accounts, mailer, logger, allowSignUp, clock, now, appUrl, localTestCode, sms, smsDailyLimit }) {
  const codes = new EmailCodes(accounts.db, mailer, { now });
  const resets = new PasswordResets(accounts.db, { now });
  const perAddress = new AttemptLimiter(accounts.db, { max: 5, lockMs: HOUR_MS, now });
  // Every sign in sends a code, so sign in is allowed more often.
  const signInsPerAddress = new AttemptLimiter(accounts.db, { max: 10, lockMs: HOUR_MS, now });
  const perConnection = new AttemptLimiter(accounts.db, { max: 30, lockMs: HOUR_MS, now });

  const attemptsPerConnection = new AttemptLimiter(accounts.db, { max: MAX_PER_CONNECTION, lockMs: HOUR_MS, now });
  const countAttempt = (req, kind) => attemptsPerConnection.reserve(`${kind}-from:${req.ip}`, 'Too many attempts from this connection.');

  const phoneCodes = new PhoneCodes(accounts.db, sms, { now });
  // Visitors of the demo can all appear to come from one address, and its SMS cost nothing.
  const smsPerConnection = new AttemptLimiter(accounts.db, { max: sms.demo ? 60 : 10, lockMs: HOUR_MS, now });
  const smsPerNumber = new AttemptLimiter(accounts.db, { max: 5, lockMs: HOUR_MS, now });
  const smsPerRequester = new AttemptLimiter(accounts.db, { max: 5, lockMs: HOUR_MS, now });
  // The most this app may spend in one day, however many people or addresses ask.
  const smsPerDay = new AttemptLimiter(accounts.db, { max: smsDailyLimit, lockMs: 24 * HOUR_MS, now });
  /** Every SMS costs money and reaches a real person. `owner` is the sign up or account that asks. */
  const countSms = async (req, phone, owner) => {
    await smsPerRequester.reserve(`sms-by:${owner}`, 'Too many SMS codes for this account.');
    await smsPerConnection.reserve(`sms-from:${req.ip}`, 'Too many SMS codes from this connection.');
    await smsPerNumber.reserve(`sms-to:${phone}`, 'Too many SMS codes to this number.');
    // Last, so that a refused request does not use up the day's messages.
    const day = new Date(now()).toISOString().slice(0, 10);
    await smsPerDay.reserve(`sms-day:${day}`, 'This app has sent all the SMS codes it may send today.');
  };
  // Failed passwords, counted per password across all accounts. The key is made with a secret that
  // lives only as long as this process, so the stored rows cannot be used to guess a password.
  const spraySecret = randomBytes(32);
  const sprayKey = (password) => `password-tried:${createHmac('sha256', spraySecret).update(password).digest('hex')}`;

  /**
   * Password guessing. Each try is counted first and given back when it succeeds. A connection
   * with too many failures only stops logins that have already failed themselves, so that one
   * person cannot lock out everyone behind the same address. Each account has its own lock too.
   */
  const unlimited = new AttemptLimiter(accounts.db, { max: Number.MAX_SAFE_INTEGER, lockMs: HOUR_MS, now });
  const guardedSignIn = async (req, login, password, check) => {
    // One password tried on many accounts. Refused before it is checked, right or wrong, and
    // without stopping anyone who uses another password.
    const count = async (key) => Number.MAX_SAFE_INTEGER - (await unlimited.reserve(key, '')).left;
    const giveBack = (key) => accounts.db.run('UPDATE attempts SET count = count - 1 WHERE key = ?', [key]);
    // Counted before the check, so that many requests sent at once cannot all slip through.
    const tried = sprayKey(password);
    if ((await count(tried)) > MAX_PER_PASSWORD) {
      await giveBack(tried);
      throw new AppError(429, 'This password cannot be used to sign in for now. Choose "Forgot password?".', {}, 60 * 60);
    }
    const from = `login-from:${req.ip}`;
    const who = `login-failed:${normalizePhone(login) ?? login.toLowerCase()}`;
    const fromCount = await count(from);
    if ((await count(who)) > 1 && fromCount > MAX_PER_CONNECTION) {
      await giveBack(tried);
      throw new AppError(429, 'Too many attempts from this connection. Try again later.', {}, 60 * 60);
    }
    let result;
    try {
      result = await check();
    } catch (error) {
      // Only a refused password stays counted, not a fault on our side.
      if (error.status !== 401 && error.status !== 429) await giveBack(tried);
      throw error;
    }
    await unlimited.clear(who);
    await giveBack(from);
    await giveBack(tried);
    return result;
  };

  /** Keeps the app from being used to flood someone's mailbox. */
  const countEmail = async (req, email, purpose) => {
    // A sign-in code is sent only after the right password, so it needs no shared limit.
    if (purpose !== 'login') await perConnection.reserve(`mail-from:${req.ip}`, 'Too many emails from this connection.');
    const limiter = purpose === 'login' ? signInsPerAddress : perAddress;
    await limiter.reserve(`mail-${purpose}:${email.toLowerCase()}`, 'Too many emails to this address.');
  };

  const isDevelopment = (req) => localTestCode && isLocalRequest(req);

  /** The second step of signing in. No session exists until its code has been typed in. */
  const sendSignInCode = async (req, { userId, email, payload }) => {
    const fixedCode = isDevelopment(req) ? LOCAL_TEST_CODE : undefined;
    if (!fixedCode) {
      if (!mailer.usable) throw new AppError(503, 'This server cannot send email yet, so nobody can sign in. Ask the person who runs it.');
      await countEmail(req, email, 'login');
    }
    const challenge = await codes.start({ purpose: 'login', email, userId, payload, fixedCode });
    return { step: 'code', email: maskEmail(email), ...challenge };
  };

  app.get('/api/session', async (req, res) => {
    const user = await accounts.user(await sessionUserId(accounts.db, req));
    res.json({
      username: user?.username ?? null,
      fullName: user?.fullName ?? '',
      phone: user?.phone ?? '',
      phoneVerified: user?.phoneVerified ?? false,
      profileComplete: Boolean(user?.fullName),
      email: user?.email ?? '',
      emailVerified: user?.emailVerified ?? false,
      hasAccounts: await accounts.any(),
      allowSignUp: allowSignUp && mailer.usable,
      sendsEmail: mailer.sends,
      demoMode: Boolean(sms.demo),
    });
  });

  app.post('/api/sign-up', async (req, res) => {
    if (!allowSignUp) throw new AppError(403, 'New accounts are switched off on this server.');
    const { fullName, email, phone, password, loadSample } = v.parse(v.signUpSchema, req.body);
    // No email code is sent if the SMS step could never follow.
    sms.assertReady(req);
    await countAttempt(req, 'sign-up');
    // With every database taken nothing is sent. None is held until the email address is proved.
    await accounts.pool?.assertAvailable();
    await countEmail(req, email, 'sign-up');
    // Hashed also for an address that is taken, so that both answers take as long.
    const passwordHash = await hashPassword(password);
    // The answer does not say whether the address has an account. Its owner is told by email.
    // Whether the phone number is taken is checked only after the email code.
    if (await accounts.hasEmail(email)) {
      const { id } = await codes.create({ purpose: 'sign-up', email, payload: { taken: true, phone } });
      try {
        await mailer.sendAccountExists(email);
      } catch (error) {
        await accounts.db.run('DELETE FROM email_codes WHERE id = ?', [id]);
        throw error;
      }
      return res.status(202).json(codes.challenge(id));
    }
    const payload = { fullName, phone, passwordHash, loadSample };
    return res.status(202).json(await codes.start({ purpose: 'sign-up', email, payload }));
  });
  // Step two of signing up: the email code. It only leads on to the SMS; there is no account yet.
  app.post('/api/sign-up/confirm', async (req, res) => {
    const input = v.parse(v.codeSchema, req.body);
    sms.assertReady(req);
    const pending = await codes.find(input.challenge, 'sign-up');
    // Checked before the email code is used up, so that it can be tried again later.
    if (pending) await phoneCodes.assertFree(pending.payload.phone, `sign-up:${pending.email}`);
    // The email code is right from here on, so a database is now held. With none free, the code
    // is not used up and can be tried again later.
    const until = now() + SMS_MINUTES * 60 * 1000;
    const { email, payload } = await codes.redeem(input.challenge, 'sign-up', input.code, null, (tx, row) =>
      accounts.pool?.reserveIn(tx, row.email, until),
    );
    let id;
    let notice;
    try {
      if (payload.taken) throw invalidField('email', 'This email already has an account. Sign in instead.');
      await accounts.checkIsFree({ email, phone: payload.phone });
      id = await phoneCodes.create({ purpose: 'sign-up', phone: payload.phone, owner: `sign-up:${email}`, payload: { ...payload, email } });
    } catch (error) {
      await accounts.pool?.release(email);
      throw error;
    }
    try {
      await countSms(req, payload.phone, `sign-up:${email}`);
      await phoneCodes.send(id, req);
    } catch (error) {
      // No SMS is on its way, so nothing is held. Asking again holds a database again.
      await accounts.pool?.release(email);
      if (!(error instanceof AppError)) throw error;
      // The email is proved, so the person can ask for the SMS again without starting over.
      await accounts.db.run('UPDATE phone_codes SET sent_at = 0 WHERE id = ?', [id]);
      notice = error.message;
    }
    res.status(202).json({ step: 'sms', ...(await phoneCodes.challenge(id)), ...(notice && { notice }) });
  });
  // Step three: the SMS code. Both are proved now, so the account is made.
  app.post('/api/sign-up/phone', async (req, res) => {
    const input = v.parse(v.codeSchema, req.body);
    sms.assertReady(req);
    const { userId, recoveryCode, loadSample } = await phoneCodes.verify({
      id: input.challenge,
      purpose: 'sign-up',
      code: input.code,
      req,
      ended: async (row) => accounts.pool?.release(JSON.parse(row.payload_json).email),
      complete: async (row, claim) => {
        const payload = JSON.parse(row.payload_json);
        const made = await accounts.create({ ...payload, phoneVerifiedBy: sms.name, claim });
        return { ...made, loadSample: payload.loadSample };
      },
    });
    if (loadSample) {
      try {
        await loadSampleData((await accounts.book(userId)).db, clock());
      } catch (error) {
        // The account exists, so its owner must still get the recovery code.
        if (!accounts.remote) throw error;
        logger.warn('The sample data was not loaded', { userId });
      }
    }
    await startSession(accounts.db, userId, req, res);
    logger.info('Account created', { userId, sampleData: loadSample });
    res.status(201).json({ recoveryCode });
  });
  app.post('/api/sms/resend', async (req, res) => {
    const { challenge } = v.parse(v.resendSchema, req.body);
    sms.assertReady(req);
    const pending = await phoneCodes.find(challenge);
    // A number change belongs to the signed-in account that started it.
    if (pending?.purpose === 'phone' && pending.user_id !== (await sessionUserId(accounts.db, req))) {
      throw new AppError(410, 'This request has expired. Start again.');
    }
    res.json(
      await phoneCodes.resend(challenge, req, async (row) => {
        const email = row.purpose === 'sign-up' ? JSON.parse(row.payload_json).email : null;
        // Counted first, so that a refused request holds no database.
        await countSms(req, row.phone, row.owner);
        if (email) await accounts.pool?.reserve(email, row.expires_at);
      }),
    );
  });
  app.post('/api/codes/resend', async (req, res) => {
    const { challenge } = v.parse(v.resendSchema, req.body);
    res.json(
      await codes.resend(challenge, {
        beforeSending: async (email, purpose) => {
          if (purpose === 'sign-up') await accounts.pool?.assertAvailable();
          await countEmail(req, email, purpose);
        },
        isDevelopment: isDevelopment(req),
      }),
    );
  });

  // Step one: the password. It never starts a session.
  app.post('/api/login', async (req, res) => {
    const input = v.parse(v.loginSchema, req.body);
    const userId = await guardedSignIn(req, input.login, input.password, () => accounts.checkLogin(input));
    const user = await accounts.user(userId);
    const payload = { remember: input.remember };
    if (!user.emailVerified) {
      // An account from before emails were needed: it has to prove an address first.
      const { id } = await codes.create({ purpose: 'login-email', email: `account:${userId}`, userId, payload });
      return res.status(202).json({ step: 'email', ticket: id, email: user.email });
    }
    return res.status(202).json(await sendSignInCode(req, { userId, email: user.email, payload }));
  });
  app.post('/api/login/email', async (req, res) => {
    const { ticket, email, recoveryCode } = v.parse(v.loginEmailSchema, req.body);
    const pending = await codes.find(ticket, 'login-email');
    if (!pending) throw new AppError(410, 'This sign in has expired. Start again.');
    // The password alone never chooses a new address for an account.
    await accounts.proveNewAddress(pending.userId, email, recoveryCode);
    await accounts.checkIsFree({ email }, pending.userId);
    res.status(202).json(await sendSignInCode(req, { userId: pending.userId, email, payload: { ...pending.payload, confirmEmail: true } }));
  });
  // Step two: the code from the email.
  app.post('/api/login/verify', async (req, res) => {
    const input = v.parse(v.codeSchema, req.body);
    // A request made with the test code works only where the test code works.
    if ((await codes.find(input.challenge, 'login'))?.payload.development && !isDevelopment(req)) {
      throw invalidField('code', 'This code is not correct. Check it and try again.');
    }
    const { email, userId, payload } = await codes.redeem(input.challenge, 'login', input.code);
    if (payload.confirmEmail) await accounts.confirmEmail(userId, email);
    await startSession(accounts.db, userId, req, res, { remember: payload.remember });
    res.json({ username: (await accounts.user(userId)).username });
  });

  // The recovery code sets a new password. Signing in afterwards still needs an emailed code.
  app.post('/api/recover', async (req, res) => {
    const input = v.parse(v.recoverSchema, req.body);
    v.checkNewPassword(input.newPassword, { email: input.login, phone: normalizePhone(input.login) ?? '' });
    const { userId, recoveryCode } = await accounts.recover(input);
    logger.info('Password reset with a recovery code', { userId });
    res.json({ recoveryCode });
  });

  // The answer is the same whether the account exists or not, and does not wait for the email.
  app.post('/api/reset', async (req, res) => {
    const { email } = v.parse(v.resetRequestSchema, req.body);
    if (!mailer.usable) throw new AppError(503, 'This server cannot send email yet. Use your recovery code.');
    await perConnection.reserve(`mail-from:${req.ip}`, 'Too many requests from this connection.');
    const user = await accounts.find(email);
    if (user?.email_verified_at && (await isWithinResetLimit(user))) {
      const link = `${appUrl}/reset-password?token=${await resets.create(user.id)}`;
      mailer.sendResetLink(user.email, link).catch(() => logger.warn('A reset link was not sent', { userId: user.id }));
    }
    res.status(202).json({ expiresInMinutes: RESET_MINUTES });
  });
  const isWithinResetLimit = async (user) => {
    try {
      await perAddress.reserve(`mail-reset:${user.email.toLowerCase()}`, '');
      return true;
    } catch {
      logger.warn('Too many reset links were asked for', { userId: user.id });
      return false;
    }
  };

  const LINK_ENDED = 'This link has expired or was already used. Ask for a new one.';
  app.post('/api/reset/check', async (req, res) => {
    const { token } = v.parse(v.resetTokenSchema, req.body);
    if (!(await resets.userId(token))) throw new AppError(410, LINK_ENDED);
    res.status(204).end();
  });
  app.post('/api/reset/confirm', async (req, res) => {
    const input = v.parse(v.resetSchema, req.body);
    const userId = await resets.userId(input.token);
    if (!userId) throw new AppError(410, LINK_ENDED);
    const user = await accounts.user(userId);
    // A password that breaks the rules does not use up the link.
    v.checkNewPassword(input.newPassword, user);
    if (!(await resets.consume(input.token))) throw new AppError(410, LINK_ENDED);
    await accounts.setPassword(userId, input.newPassword);
    logger.info('Password reset by email', { userId });
    tellOwner(mailer, user, 'Your password was changed', 'The password of your GST Invoicing account was changed with a link sent to this email address.');
    res.status(204).end();
  });
  return { codes, countEmail, phoneCodes, countSms };
}

/** A notice after a change that an attacker might make. A failure must not undo the change. */
function tellOwner(mailer, user, subject, text) {
  if (!mailer.sends || !user.emailVerified) return;
  const advice = 'If this was not you, choose "Forgot password?" on the sign-in page now.';
  mailer.send({ to: user.email, subject, text: `${text}\n\n${advice}` }, 'security').catch(() => {});
}

/** Routes for the signed-in user's own account. They also work while the email is not confirmed yet. */
export function addAccountRoutes(app, { accounts, mailer, logger, sms, now }, { codes, countEmail, phoneCodes, countSms }) {
  const changes = new AttemptLimiter(accounts.db, { max: 10, lockMs: HOUR_MS, now });
  const countChange = (key) => changes.reserve(`change:${key}`, 'Too many changes were tried.');
  app.post('/api/logout', async (req, res) => {
    await endSession(accounts.db, req, res);
    res.status(204).end();
  });

  app.post('/api/profile', async (req, res) => {
    const { fullName } = v.parse(v.profileSchema, req.body);
    await accounts.setName(req.user.id, fullName);
    res.status(204).end();
  });

  // Adding or changing a number: the password first, then a code sent to the new number.
  app.post('/api/phone', async (req, res) => {
    const { phone, currentPassword } = v.parse(v.phoneSchema, req.body);
    sms.assertReady(req);
    await accounts.confirmPassword(req.user.id, currentPassword);
    if (normalizePhone(currentPassword) === phone) {
      throw invalidField('phone', 'Your password is this phone number. Change the password first.');
    }
    // Before the check below, so that it cannot be used to look up many numbers.
    await countChange(`phone:${req.user.id}`);
    if (req.user.phoneVerified && req.user.phone === phone) throw invalidField('phone', 'This is already your verified number.');
    await accounts.checkIsFree({ phone }, req.user.id);
    const owner = `user:${req.user.id}`;
    await phoneCodes.assertFree(phone, owner);
    await countSms(req, phone, owner);
    const id = await phoneCodes.create({ purpose: 'phone', phone, owner, userId: req.user.id });
    try {
      await phoneCodes.send(id, req);
    } catch (error) {
      await accounts.db.run('DELETE FROM phone_codes WHERE id = ?', [id]);
      throw error;
    }
    res.status(202).json(await phoneCodes.challenge(id));
  });
  app.post('/api/phone/verify', async (req, res) => {
    const input = v.parse(v.codeSchema, req.body);
    sms.assertReady(req);
    await phoneCodes.verify({
      id: input.challenge,
      purpose: 'phone',
      code: input.code,
      userId: req.user.id,
      req,
      complete: (row, claim) => accounts.verifyPhone(req.user.id, row.phone, sms.name, claim),
    });
    logger.info('Phone number verified', { userId: req.user.id });
    tellOwner(mailer, req.user, 'Your phone number was changed', 'A phone number was verified for your GST Invoicing account.');
    res.status(204).end();
  });

  app.post('/api/email', async (req, res) => {
    const { email, currentPassword, recoveryCode } = v.parse(v.emailSchema, req.body);
    await accounts.confirmPassword(req.user.id, currentPassword);
    if (currentPassword.toLowerCase() === email.toLowerCase()) {
      throw invalidField('email', 'Your password is this email address. Change the password first.');
    }
    // An account that never proved an address may only get the one on file with a password alone.
    if (!req.user.emailVerified) await accounts.proveNewAddress(req.user.id, email, recoveryCode);
    // Counted before the check, so that it cannot be used to look up many addresses.
    await countEmail(req, email, 'change-email');
    await accounts.checkIsFree({ email }, req.user.id);
    res.status(202).json(await codes.start({ purpose: 'change-email', email, userId: req.user.id }));
  });
  app.post('/api/email/confirm', async (req, res) => {
    const input = v.parse(v.codeSchema, req.body);
    const { email } = await codes.redeem(input.challenge, 'change-email', input.code, req.user.id);
    await accounts.confirmEmail(req.user.id, email);
    logger.info('Email confirmed', { userId: req.user.id });
    tellOwner(mailer, req.user, 'Your email address was changed', 'Your GST Invoicing account now uses another email address.');
    res.status(204).end();
  });

  app.put('/api/password', async (req, res) => {
    const input = v.parse(v.passwordSchema, req.body);
    v.checkNewPassword(input.newPassword, req.user);
    await accounts.changePassword(req.user.id, input);
    await startSession(accounts.db, req.user.id, req, res);
    tellOwner(mailer, req.user, 'Your password was changed', 'The password of your GST Invoicing account was changed in Settings.');
    res.status(204).end();
  });
  app.post('/api/recovery-code', async (req, res) => {
    // Otherwise a password alone could make the code that proves who owns an old account.
    if (!req.user.emailVerified) throw new AppError(403, 'Confirm your email address first.');
    const { currentPassword } = v.parse(v.confirmSchema, req.body);
    res.json({ recoveryCode: await accounts.renewRecoveryCode(req.user.id, currentPassword) });
  });

  app.get('/api/sessions', async (req, res) => res.json(await listSessions(accounts.db, req.user.id, req)));
  app.post('/api/sessions/end-others', async (req, res) => res.json({ ended: await endOtherSessions(accounts.db, req.user.id, req) }));

  app.delete('/api/account', async (req, res) => {
    const { currentPassword } = v.parse(v.confirmSchema, req.body);
    await accounts.remove(req.user.id, currentPassword);
    await endSession(accounts.db, req, res);
    logger.info('Account deleted', { userId: req.user.id });
    tellOwner(mailer, req.user, 'Your account was deleted', 'Your GST Invoicing account and all its data were deleted.');
    res.status(204).end();
  });
}
