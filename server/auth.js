import { createHash, randomBytes } from 'node:crypto';

const COOKIE = 'gst_session';
const HOUR_MS = 60 * 60 * 1000;
const NORMAL_MS = 12 * HOUR_MS;
const REMEMBERED_MS = 30 * 24 * HOUR_MS;
const SEEN_EVERY_MS = 5 * 60 * 1000;

const hashToken = (token) => createHash('sha256').update(token).digest('hex');

/** Without `remember` the cookie also disappears when the browser is closed. */
export function startSession(db, userId, req, res, { remember = false } = {}) {
  const token = randomBytes(32).toString('base64url');
  const lifetime = remember ? REMEMBERED_MS : NORMAL_MS;
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, expires_at, created_at, last_seen_at, user_agent)
     VALUES (@hash, @userId, @expiresAt, @now, @now, @userAgent)`,
  ).run({
    hash: hashToken(token),
    userId,
    expiresAt: Date.now() + lifetime,
    now: Date.now(),
    userAgent: (req.headers['user-agent'] ?? '').slice(0, 300),
  });
  res.cookie(COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: req.secure,
    path: '/',
    ...(remember && { maxAge: lifetime }),
  });
}

function readToken(req) {
  const pairs = (req.headers.cookie ?? '').split(';').map((pair) => pair.trim().split('='));
  return pairs.find(([name]) => name === COOKIE)?.[1];
}

export function endSession(db, req, res) {
  const token = readToken(req);
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
  res.clearCookie(COOKIE, { path: '/' });
}

/** The id of the signed-in user, or null. */
export function sessionUserId(db, req) {
  const token = readToken(req);
  if (!token) return null;
  const session = db.prepare('SELECT user_id, last_seen_at FROM sessions WHERE token_hash = ? AND expires_at > ?').get(hashToken(token), Date.now());
  if (session && Date.now() - session.last_seen_at > SEEN_EVERY_MS) {
    db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(Date.now(), hashToken(token));
  }
  return session?.user_id ?? null;
}

/** The devices that are signed in, with the one that asks first. */
export function listSessions(db, userId, req) {
  return db
    .prepare(
      `SELECT rowid AS id, user_agent AS userAgent, created_at AS createdAt, last_seen_at AS lastSeenAt, token_hash = @hash AS current
       FROM sessions WHERE user_id = @userId AND expires_at > @now ORDER BY current DESC, last_seen_at DESC`,
    )
    .all({ userId, now: Date.now(), hash: hashToken(readToken(req)) })
    .map((session) => ({ ...session, current: Boolean(session.current) }));
}

export function endOtherSessions(db, userId, req) {
  return db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(userId, hashToken(readToken(req))).changes;
}
