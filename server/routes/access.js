import { createHmac, randomBytes } from 'node:crypto';
import { AttemptLimiter } from '../accounts.js';
import { endOtherSessions, endSession, listSessions, sessionUserId, startSession } from '../auth.js';
import { EmailCodes } from '../emailCodes.js';
import { AppError, invalidField } from '../errors.js';
import { PasswordResets, RESET_MINUTES } from '../passwordResets.js';
import { PhoneCodes } from '../phoneCodes.js';
import { SMS_MINUTES } from '../sms.js';
import { hashPassword } from '../passwords.js';
import * as v from '../validation.js';
import { normalizePhone } from '../../shared/phone.js';
import { addSample } from '../services/sample.js';
import { connectionKey } from '../connection.js';
import { scrub } from '../books/secrets.js';

const HOUR_MS = 60 * 60 * 1000;
// Failed sign ins and sign-up requests from one connection in an hour. Behind a proxy many people
// can share one address, so for sign in this never stops someone who has not failed themselves.
const MAX_PER_CONNECTION = 100;
// Failed sign ins with one and the same password in an hour, over all accounts.
const MAX_PER_PASSWORD = 10;
// Wrong sign-up codes from one connection in an hour. Each code has its own limit of five tries.
const MAX_WRONG_CODES = 50;
export const NEW_ACCOUNT_LIMITS = { perConnection: 20, perDay: 100 };

/** Enough to recognise your own address, without showing all of it. */
const maskEmail = (email) => email.replace(/^(.)[^@]*/, '$1***');

/** Why something failed, for the log. Never the values that were being saved. */
const reasonOf = (error) => scrub(String(error.code ?? error.kind ?? error.name));

/** Routes that work before signing in: sign in, sign up and a forgotten password. */
export function addPublicRoutes(app, { accounts, mailer, logger, allowSignUp, clock, now, appUrl, sms, smsDailyLimit, requirePhone, newAccountLimits = NEW_ACCOUNT_LIMITS }) {
  const codes = new EmailCodes(accounts.db, mailer, { now });
  const resets = new PasswordResets(accounts.db, { now });
  const perAddress = new AttemptLimiter(accounts.db, { max: 5, lockMs: HOUR_MS, now });
  // Every sign in sends a code, so sign in is allowed more often.
  const signInsPerAddress = new AttemptLimiter(accounts.db, { max: 10, lockMs: HOUR_MS, now });
  const perConnection = new AttemptLimiter(accounts.db, { max: 30, lockMs: HOUR_MS, now });

  const attemptsPerConnection = new AttemptLimiter(accounts.db, { max: MAX_PER_CONNECTION, lockMs: HOUR_MS, now });
  const countAttempt = (req, kind) => attemptsPerConnection.reserve(`${kind}-from:${connectionKey(req.ip)}`, 'Too many attempts from this connection.');

  const phoneCodes = new PhoneCodes(accounts.db, sms, { now });
  const smsPerConnection = new AttemptLimiter(accounts.db, { max: 10, lockMs: HOUR_MS, now });
  const smsPerNumber = new AttemptLimiter(accounts.db, { max: 5, lockMs: HOUR_MS, now });
  const smsPerRequester = new AttemptLimiter(accounts.db, { max: 5, lockMs: HOUR_MS, now });
  // The most this app may spend in one day, however many people or addresses ask.
  const smsPerDay = new AttemptLimiter(accounts.db, { max: smsDailyLimit, lockMs: 24 * HOUR_MS, now });
  /** Every SMS costs money and reaches a real person. `owner` is the sign up or account that asks. */
  const countSms = async (req, phone, owner) => {
    await smsPerRequester.reserve(`sms-by:${owner}`, 'Too many SMS codes for this account.');
    await smsPerConnection.reserve(`sms-from:${connectionKey(req.ip)}`, 'Too many SMS codes from this connection.');
    await smsPerNumber.reserve(`sms-to:${phone}`, 'Too many SMS codes to this number.');
    // Last, so that a refused request does not use up the day's messages.
    const day = new Date(now()).toISOString().slice(0, 10);
    await smsPerDay.reserve(`sms-day:${day}`, 'This app has sent all the SMS codes it may send today.');
  };

  // Every account takes a database, so there is a limit on how many are made, for one connection and
  // for everyone together. Both can be changed in the settings, and both end by themselves.
  const accountsPerConnection = new AttemptLimiter(accounts.db, { max: newAccountLimits.perConnection, lockMs: HOUR_MS, now });
  const accountsPerDay = new AttemptLimiter(accounts.db, { max: newAccountLimits.perDay, lockMs: 24 * HOUR_MS, now });
  const accountLimits = (req) => [
    [accountsPerConnection, `accounts-from:${connectionKey(req.ip)}`, 'Too many new accounts from this connection.'],
    [accountsPerDay, 'accounts-day', 'No more new accounts can be made here for now.'],
  ];
  /** Tells people before they fill in codes for nothing. */
  const assertAccountsAllowed = async (req) => {
    for (const [limiter, key, reason] of accountLimits(req)) await limiter.assertOpen(key, reason);
  };
  /** Counted before the account is made, so that requests sent together cannot all slip through. */
  const countNewAccount = async (req) => {
    const counted = [];
    const giveBack = async () => {
      for (const [limiter, key] of counted) await limiter.giveBack(key).catch(() => {});
    };
    for (const [limiter, key, reason] of accountLimits(req)) {
      try {
        await limiter.reserve(key, reason);
      } catch (error) {
        await giveBack();
        throw error;
      }
      counted.push([limiter, key]);
    }
    return giveBack;
  };
  const wrongCodes = new AttemptLimiter(accounts.db, { max: MAX_WRONG_CODES, lockMs: HOUR_MS, now });
  /** Run the check of a sign-up code. Only a refused code stays counted. */
  const guardedCode = async (req, check) => {
    const key = `sign-up-code-from:${connectionKey(req.ip)}`;
    await wrongCodes.reserve(key, 'Too many wrong codes from this connection.');
    try {
      const result = await check();
      await wrongCodes.giveBack(key);
      return result;
    } catch (error) {
      if (!error.fields?.code) await wrongCodes.giveBack(key).catch(() => {});
      throw error;
    }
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
    const from = `login-from:${connectionKey(req.ip)}`;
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
    if (purpose !== 'login') await perConnection.reserve(`mail-from:${connectionKey(req.ip)}`, 'Too many emails from this connection.');
    const limiter = purpose === 'login' ? signInsPerAddress : perAddress;
    await limiter.reserve(`mail-${purpose}:${email.toLowerCase()}`, 'Too many emails to this address.');
  };

  /** The second step of signing in. No session exists until its code has been typed in. */
  const sendSignInCode = async (req, { userId, email, payload }) => {
    if (!mailer.usable) throw new AppError(503, 'This server cannot send email yet, so nobody can sign in. Ask the person who runs it.');
    await countEmail(req, email, 'login');
    const challenge = await codes.start({ purpose: 'login', email, userId, payload });
    return { step: 'code', email: maskEmail(email), ...challenge };
  };

  const canSendSms = () => {
    try {
      sms.assertReady();
      return true;
    } catch {
      return false;
    }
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
      // Whether signing up includes an SMS code, and whether this server can send one.
      phoneStep: requirePhone,
      sendsSms: canSendSms(),
    });
  });

  app.post('/api/sign-up', async (req, res) => {
    if (!allowSignUp) throw new AppError(403, 'New accounts are switched off on this server.');
    const { fullName, email, phone, password, loadSample } = v.parse(v.signUpSchema, req.body);
    // No email code is sent if the SMS step could never follow.
    if (requirePhone) sms.assertReady(req);
    else await accounts.assertPhoneUnused(phone);
    await countAttempt(req, 'sign-up');
    await assertAccountsAllowed(req);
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
  /**
   * The last answer of a sign up. The account exists by now, so the recovery code is always in it,
   * whatever else went wrong: it is shown only this once.
   */
  const openAccount = async (req, res, { userId, recoveryCode, sample }) => {
    let signedIn = true;
    try {
      await startSession(accounts.db, userId, req, res);
    } catch (error) {
      signedIn = false;
      logger.error('A new account could not be signed in', { userId, reason: reasonOf(error) });
    }
    logger.info('Account created', { userId, ...(sample && { sample }) });
    res.status(201).json({ recoveryCode, signedIn, ...(sample && { sample }) });
  };
  const createAccount = async (req, values) => {
    const giveBack = await countNewAccount(req);
    let created;
    try {
      created = await accounts.create(values);
    } catch (error) {
      await giveBack();
      if (error instanceof AppError) throw error;
      logger.error('An account could not be created', { reason: reasonOf(error), outcomeUnknown: Boolean(error.outcomeUnknown) });
      throw new AppError(
        503,
        error.outcomeUnknown
          ? 'The database did not answer, so we do not know whether your account was made. Wait a minute and try to sign in. If that does not work, sign up again.'
          : 'Your account was not created, because the database could not save it. Nothing was kept. Please sign up again in a few minutes.',
      );
    }
    return values.loadSample ? { ...created, sample: await startWithSample(created.userId) } : created;
  };
  /** The sample is an extra. Without it the account is complete and its book is empty. */
  const startWithSample = async (userId) => {
    try {
      await addSample((await accounts.book(userId)).db, clock());
      return 'added';
    } catch (error) {
      logger.warn('The sample records could not be added to a new account', { userId, reason: reasonOf(error) });
      return 'failed';
    }
  };

  // Step two of signing up: the email code. It only leads on to the SMS; there is no account yet.
  // Without the phone step (no SMS service is set up) the account is made here.
  app.post('/api/sign-up/confirm', async (req, res) => {
    const input = v.parse(v.codeSchema, req.body);
    if (requirePhone) sms.assertReady(req);
    const pending = await codes.find(input.challenge, 'sign-up');
    // Checked before the email code is used up, so that it can be tried again later.
    if (pending && requirePhone) await phoneCodes.assertFree(pending.payload.phone, `sign-up:${pending.email}`);
    if (pending && !pending.payload.taken) {
      await assertAccountsAllowed(req);
      if (!requirePhone) await accounts.assertPhoneUnused(pending.payload.phone);
    }
    // The email code is right from here on, so a database is now held. With none free, the code
    // is not used up and can be tried again later.
    const until = now() + SMS_MINUTES * 60 * 1000;
    const { email, payload } = await guardedCode(req, () =>
      codes.redeem(input.challenge, 'sign-up', input.code, null, (tx, row) => accounts.pool?.reserveIn(tx, row.email, until)),
    );
    let id;
    let notice;
    try {
      if (payload.taken) throw invalidField('email', 'This email already has an account. Sign in instead.');
      await accounts.checkIsFree({ email, phone: payload.phone });
      if (!requirePhone) return await openAccount(req, res, await createAccount(req, { ...payload, email }));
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
    return res.status(202).json({ step: 'sms', ...(await phoneCodes.challenge(id)), ...(notice && { notice }) });
  });
  // Step three: the SMS code. Both are proved now, so the account is made.
  app.post('/api/sign-up/phone', async (req, res) => {
    const input = v.parse(v.codeSchema, req.body);
    sms.assertReady(req);
    await assertAccountsAllowed(req);
    const created = await guardedCode(req, () =>
      phoneCodes.verify({
        id: input.challenge,
        purpose: 'sign-up',
        code: input.code,
        req,
        ended: async (row) => accounts.pool?.release(JSON.parse(row.payload_json).email),
        complete: async (row, claim) => {
          const payload = JSON.parse(row.payload_json);
          return await createAccount(req, { ...payload, phoneVerifiedBy: sms.name, claim });
        },
      }),
    );
    await openAccount(req, res, created);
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
        }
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
    await perConnection.reserve(`mail-from:${connectionKey(req.ip)}`, 'Too many requests from this connection.');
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

