import { createHash, randomBytes } from 'node:crypto';

const COOKIE = 'gst_session';
const HOUR_MS = 60 * 60 * 1000;
const NORMAL_MS = 12 * HOUR_MS;
const REMEMBERED_MS = 30 * 24 * HOUR_MS;
const SEEN_EVERY_MS = 5 * 60 * 1000;

const hashToken = (token) => createHash('sha256').update(token).digest('hex');

/** Without `remember` the cookie also disappears when the browser is closed. */
export async function startSession(db, userId, req, res, { remember = false } = {}) {
  const token = randomBytes(32).toString('base64url');
  const lifetime = remember ? REMEMBERED_MS : NORMAL_MS;
  await db.run('DELETE FROM sessions WHERE expires_at < ?', [Date.now()]);
  // Whatever session this browser came with ends here, so that it can never carry over.
  const previous = readToken(req);
  if (previous) await db.run('DELETE FROM sessions WHERE token_hash = ?', [hashToken(previous)]);
  await db.run(
    `INSERT INTO sessions (token_hash, user_id, expires_at, created_at, last_seen_at, user_agent)
     VALUES (@hash, @userId, @expiresAt, @now, @now, @userAgent)`,
    {
      hash: hashToken(token),
      userId,
      expiresAt: Date.now() + lifetime,
      now: Date.now(),
      userAgent: (req.headers['user-agent'] ?? '').slice(0, 300),
    },
  );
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

export async function endSession(db, req, res) {
  const token = readToken(req);
  if (token) await db.run('DELETE FROM sessions WHERE token_hash = ?', [hashToken(token)]);
  res.clearCookie(COOKIE, { path: '/' });
}

/** The id of the signed-in user, or null. */
export async function sessionUserId(db, req) {
  const token = readToken(req);
  if (!token) return null;
  const session = await db.get('SELECT user_id, last_seen_at FROM sessions WHERE token_hash = ? AND expires_at > ?', [hashToken(token), Date.now()]);
  if (session && Date.now() - session.last_seen_at > SEEN_EVERY_MS) {
    await db.run('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?', [Date.now(), hashToken(token)]);
  }
  return session?.user_id ?? null;
}

/** The devices that are signed in, with the one that asks first. */
export async function listSessions(db, userId, req) {
  const sessions = await db.all(
    `SELECT rowid AS id, user_agent AS userAgent, created_at AS createdAt, last_seen_at AS lastSeenAt, token_hash = @hash AS current
     FROM sessions WHERE user_id = @userId AND expires_at > @now ORDER BY current DESC, last_seen_at DESC`,
    { userId, now: Date.now(), hash: hashToken(readToken(req)) },
  );
  return sessions.map((session) => ({ ...session, current: Boolean(session.current) }));
}

export async function endOtherSessions(db, userId, req) {
  return (await db.run('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', [userId, hashToken(readToken(req))])).changes;
}
