import { AttemptLimiter } from '../accounts.js';
import { endOtherSessions, endSession, listSessions, sessionUserId, startSession } from '../auth.js';
import { EmailCodes } from '../emailCodes.js';
import { AppError } from '../errors.js';
import { hashPassword } from '../passwords.js';
import { loadSampleData } from '../services/sample.js';
import * as v from '../validation.js';

const HOUR_MS = 60 * 60 * 1000;

/** Routes that work before signing in: sign in, sign up and a forgotten password. */
export function addPublicRoutes(app, { accounts, mailer, logger, allowSignUp, clock, now }) {
  const codes = new EmailCodes(accounts.db, mailer, { now });
  const perAddress = new AttemptLimiter(accounts.db, { max: 5, lockMs: HOUR_MS, now });
  const perConnection = new AttemptLimiter(accounts.db, { max: 20, lockMs: HOUR_MS, now });

  /** Keeps the app from being used to flood someone's mailbox. */
  const countEmail = (req, email) => {
    perConnection.reserve(`mail-from:${req.ip}`, 'Too many emails from this connection.');
    perAddress.reserve(`mail-to:${email.toLowerCase()}`, 'Too many emails to this address.');
  };

  const isWithinLimit = (user) => {
    try {
      perAddress.reserve(`mail-to:${user.email.toLowerCase()}`, '');
      return true;
    } catch {
      logger.warn('Too many reset codes were asked for', { userId: user.id });
      return false;
    }
  };

  app.get('/api/session', (req, res) => {
    const user = accounts.user(sessionUserId(accounts.db, req));
    res.json({
      username: user?.username ?? null,
      email: user?.email ?? '',
      emailVerified: user?.emailVerified ?? false,
      hasAccounts: accounts.any(),
      allowSignUp: allowSignUp && mailer.usable,
      sendsEmail: mailer.sends,
    });
  });

  app.post('/api/sign-up', async (req, res) => {
    if (!allowSignUp) throw new AppError(403, 'New accounts are switched off on this server.');
    const { username, email, password, loadSample } = v.parse(v.signUpSchema, req.body);
    accounts.checkIsFree({ username, email });
    countEmail(req, email);
    const payload = { username, passwordHash: await hashPassword(password), loadSample };
    res.status(202).json(await codes.start({ purpose: 'sign-up', email, payload }));
  });
  app.post('/api/sign-up/confirm', (req, res) => {
    const input = v.parse(v.codeSchema, req.body);
    const { email, payload } = codes.redeem(input.challenge, 'sign-up', input.code);
    const { userId, recoveryCode } = accounts.create({ ...payload, email });
    if (payload.loadSample) loadSampleData(accounts.book(userId).db, clock());
    startSession(accounts.db, userId, req, res);
    logger.info('Account created', { userId, sampleData: payload.loadSample });
    res.status(201).json({ username: payload.username, recoveryCode });
  });
  app.post('/api/codes/resend', async (req, res) => {
    const { challenge } = v.parse(v.resendSchema, req.body);
    res.json(await codes.resend(challenge, (email) => countEmail(req, email)));
  });

  app.post('/api/login', async (req, res) => {
    const input = v.parse(v.loginSchema, req.body);
    const userId = await accounts.checkLogin(input);
    startSession(accounts.db, userId, req, res, { remember: input.remember });
    res.json({ username: accounts.user(userId).username });
  });

  app.post('/api/recover', async (req, res) => {
    const input = v.parse(v.recoverSchema, req.body);
    v.checkNewPassword(input.newPassword, { username: input.login });
    const { userId, recoveryCode } = await accounts.recover(input);
    startSession(accounts.db, userId, req, res);
    logger.info('Password reset with a recovery code', { userId });
    res.json({ recoveryCode });
  });

  // The answer is the same whether the account exists or not, and does not wait for the email.
  app.post('/api/reset', (req, res) => {
    const { login } = v.parse(v.resetRequestSchema, req.body);
    if (!mailer.usable) throw new AppError(503, 'This server cannot send email yet. Use your recovery code.');
    perConnection.reserve(`mail-from:${req.ip}`, 'Too many requests from this connection.');
    const user = accounts.find(login);
    // Without a confirmed address the request is only for show: it has no user and nothing is sent.
    // The same goes for the sixth request in an hour, so that nobody can guess at code after code.
    const canSend = Boolean(user?.email_verified_at) && isWithinLimit(user);
    const { id, code } = codes.create({
      purpose: 'reset-password',
      email: canSend ? user.email : `for-show:${login}`,
      userId: canSend ? user.id : null,
    });
    if (canSend) mailer.sendCode(user.email, 'reset-password', code).catch(() => logger.warn('A reset code was not sent', { userId: user.id }));
    res.status(202).json(codes.challenge(id));
  });
  app.post('/api/reset/confirm', async (req, res) => {
    const input = v.parse(v.resetSchema, req.body);
    v.checkNewPassword(input.newPassword);
    const { userId } = codes.redeem(input.challenge, 'reset-password', input.code);
    if (!userId) throw new AppError(400, 'This request no longer works. Start again.');
    const user = accounts.user(userId);
    await accounts.setPassword(userId, input.newPassword);
    startSession(accounts.db, userId, req, res);
    logger.info('Password reset by email', { userId });
    tellOwner(mailer, user, 'Your password was changed', 'The password of your GST Invoicing account was changed with a code from this email address.');
    res.status(204).end();
  });
  return { codes, countEmail };
}

/** A notice after a change that an attacker might make. A failure must not undo the change. */
function tellOwner(mailer, user, subject, text) {
  if (!mailer.sends || !user.emailVerified) return;
  const advice = 'If this was not you, choose "Forgot password?" on the sign-in page now.';
  mailer.send({ to: user.email, subject, text: `${text}\n\n${advice}` }).catch(() => {});
}

/** Routes for the signed-in user's own account. They also work while the email is not confirmed yet. */
export function addAccountRoutes(app, { accounts, mailer, logger }, { codes, countEmail }) {
  app.post('/api/logout', (req, res) => {
    endSession(accounts.db, req, res);
    res.status(204).end();
  });

  app.post('/api/email', async (req, res) => {
    const { email, currentPassword } = v.parse(v.emailSchema, req.body);
    // The first address comes straight after signing in. Changing a confirmed one needs the password.
    if (req.user.emailVerified) await accounts.confirmPassword(req.user.id, currentPassword);
    accounts.checkIsFree({ email }, req.user.id);
    countEmail(req, email);
    res.status(202).json(await codes.start({ purpose: 'change-email', email, userId: req.user.id }));
  });
  app.post('/api/email/confirm', (req, res) => {
    const input = v.parse(v.codeSchema, req.body);
    const { email } = codes.redeem(input.challenge, 'change-email', input.code, req.user.id);
    accounts.confirmEmail(req.user.id, email);
    logger.info('Email confirmed', { userId: req.user.id });
    tellOwner(mailer, req.user, 'Your email address was changed', 'Your GST Invoicing account now uses another email address.');
    res.status(204).end();
  });

  app.put('/api/password', async (req, res) => {
    const input = v.parse(v.passwordSchema, req.body);
    v.checkNewPassword(input.newPassword, req.user);
    await accounts.changePassword(req.user.id, input);
    startSession(accounts.db, req.user.id, req, res);
    tellOwner(mailer, req.user, 'Your password was changed', 'The password of your GST Invoicing account was changed in Settings.');
    res.status(204).end();
  });
  app.post('/api/recovery-code', async (req, res) => {
    const { currentPassword } = v.parse(v.confirmSchema, req.body);
    res.json({ recoveryCode: await accounts.renewRecoveryCode(req.user.id, currentPassword) });
  });

  app.get('/api/sessions', (req, res) => res.json(listSessions(accounts.db, req.user.id, req)));
  app.post('/api/sessions/end-others', (req, res) => res.json({ ended: endOtherSessions(accounts.db, req.user.id, req) }));

  app.delete('/api/account', async (req, res) => {
    const { currentPassword } = v.parse(v.confirmSchema, req.body);
    await accounts.remove(req.user.id, currentPassword);
    endSession(accounts.db, req, res);
    logger.info('Account deleted', { userId: req.user.id });
    tellOwner(mailer, req.user, 'Your account was deleted', 'Your GST Invoicing account and all its data were deleted.');
    res.status(204).end();
  });
}
