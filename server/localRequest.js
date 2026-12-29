const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOCAL_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

// Headers that proxies, tunnels and content networks add.
const PROXY_HEADERS = new Set(['forwarded', 'via', 'x-real-ip', 'x-client-ip', 'true-client-ip', 'x-original-host', 'cdn-loop']);
const isProxyHeader = (name) => PROXY_HEADERS.has(name) || /^(x-forwarded-|cf-|fly-|x-vercel-|ngrok-)/.test(name);

const isLocalUrl = (url) => URL.canParse(url) && LOCAL_NAMES.has(new URL(url).hostname);

/**
 * True only for a browser on this computer that talks to the app directly: the connection,
 * the Host header and the Origin must all be local, and no proxy may be in between.
 * It guards the fixed test code, so anything unclear counts as not local.
 */
export function isLocalRequest(req) {
  const { host, origin } = req.headers;
  if (!LOOPBACK.has(req.socket.remoteAddress)) return false;
  if (Object.keys(req.headers).some(isProxyHeader)) return false;
  if (!host || !isLocalUrl(`http://${host}`)) return false;
  return !origin || isLocalUrl(origin);
}
