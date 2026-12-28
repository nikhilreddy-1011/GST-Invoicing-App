import { AttemptLimiter } from '../accounts.js';
import { endOtherSessions, endSession, listSessions, sessionUserId, startSession } from '../auth.js';
import { EmailCodes } from '../emailCodes.js';
import { AppError, invalidField } from '../errors.js';
import { isLocalRequest } from '../localRequest.js';
import { PasswordResets, RESET_MINUTES } from '../passwordResets.js';
import { hashPassword } from '../passwords.js';
import { loadSampleData } from '../services/sample.js';
import * as v from '../validation.js';

const HOUR_MS = 60 * 60 * 1000;
// Only for testing on the developer's own computer. See isDevelopment below.
const LOCAL_TEST_CODE = '123456';

/** Routes that work before signing in: sign in, sign up and a forgotten password. */
export function addPublicRoutes(app, { accounts, mailer, logger, allowSignUp, clock, now, appUrl, localTestCode }) {
  const codes = new EmailCodes(accounts.db, mailer, { now });
  const resets = new PasswordResets(accounts.db, { now });
  const perAddress = new AttemptLimiter(accounts.db, { max: 5, lockMs: HOUR_MS, now });
  // Every sign in sends a code, so sign in is allowed more often.
  const signInsPerAddress = new AttemptLimiter(accounts.db, { max: 10, lockMs: HOUR_MS, now });
  const perConnection = new AttemptLimiter(accounts.db, { max: 30, lockMs: HOUR_MS, now });

  /** Keeps the app from being used to flood someone's mailbox. */
  const countEmail = async (req, email, purpose) => {
    await perConnection.reserve(`mail-from:${req.ip}`, 'Too many emails from this connection.');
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
    return { step: 'code', email, ...challenge };
  };

  app.get('/api/session', async (req, res) => {
    const user = await accounts.user(await sessionUserId(accounts.db, req));
    res.json({
      username: user?.username ?? null,
      email: user?.email ?? '',
      emailVerified: user?.emailVerified ?? false,
      hasAccounts: await accounts.any(),
      allowSignUp: allowSignUp && mailer.usable,
      sendsEmail: mailer.sends,
    });
  });

  app.post('/api/sign-up', async (req, res) => {
    if (!allowSignUp) throw new AppError(403, 'New accounts are switched off on this server.');
    const { username, email, password, loadSample } = v.parse(v.signUpSchema, req.body);
    await accounts.checkIsFree({ username, email });
    await countEmail(req, email, 'sign-up');
    const payload = { username, passwordHash: await hashPassword(password), loadSample };
    // With a pool of databases, one is held before any code is sent. With none free, nothing is sent.
    await accounts.pool?.reserve(email);
    try {
      res.status(202).json(await codes.start({ purpose: 'sign-up', email, payload }));
    } catch (error) {
      await accounts.pool?.release(email);
      throw error;
    }
  });
  app.post('/api/sign-up/confirm', async (req, res) => {
    const input = v.parse(v.codeSchema, req.body);
    const { email, payload } = await codes.redeem(input.challenge, 'sign-up', input.code);
    const { userId, recoveryCode } = await accounts.create({ ...payload, email });
    if (payload.loadSample) {
      try {
        await loadSampleData((await accounts.book(userId)).db, clock());
      } catch (error) {
        // The account exists, so its owner must still get the recovery code.
        if (!accounts.remote) throw error;
        logger.warn('The sample data was not loaded', { userId });
      }
    }
    await startSession(accounts.db, userId, req, res);
    logger.info('Account created', { userId, sampleData: payload.loadSample });
    res.status(201).json({ username: payload.username, recoveryCode });
  });
  app.post('/api/codes/resend', async (req, res) => {
    const { challenge } = v.parse(v.resendSchema, req.body);
    res.json(
      await codes.resend(challenge, {
        beforeSending: async (email, purpose) => {
          // Holds the database for longer, or takes one again if the time ran out.
          if (purpose === 'sign-up') await accounts.pool?.reserve(email);
          await countEmail(req, email, purpose);
        },
        isDevelopment: isDevelopment(req),
      }),
    );
  });

  // Step one: the password. It never starts a session.
  app.post('/api/login', async (req, res) => {
    const input = v.parse(v.loginSchema, req.body);
    const userId = await accounts.checkLogin(input);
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
    const { ticket, email } = v.parse(v.loginEmailSchema, req.body);
    const pending = await codes.find(ticket, 'login-email');
    if (!pending) throw new AppError(410, 'This sign in has expired. Start again.');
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
    v.checkNewPassword(input.newPassword, { username: input.login });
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
  return { codes, countEmail };
}

/** A notice after a change that an attacker might make. A failure must not undo the change. */
function tellOwner(mailer, user, subject, text) {
  if (!mailer.sends || !user.emailVerified) return;
  const advice = 'If this was not you, choose "Forgot password?" on the sign-in page now.';
  mailer.send({ to: user.email, subject, text: `${text}\n\n${advice}` }, 'security').catch(() => {});
}

/** Routes for the signed-in user's own account. They also work while the email is not confirmed yet. */
export function addAccountRoutes(app, { accounts, mailer, logger }, { codes, countEmail }) {
  app.post('/api/logout', async (req, res) => {
    await endSession(accounts.db, req, res);
    res.status(204).end();
  });

  app.post('/api/email', async (req, res) => {
    const { email, currentPassword } = v.parse(v.emailSchema, req.body);
    // The first address comes straight after signing in. Changing a confirmed one needs the password.
    if (req.user.emailVerified) await accounts.confirmPassword(req.user.id, currentPassword);
    await accounts.checkIsFree({ email }, req.user.id);
    await countEmail(req, email, 'change-email');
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
