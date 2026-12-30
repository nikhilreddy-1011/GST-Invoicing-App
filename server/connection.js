import { isIPv6 } from 'node:net';

/**
 * What the limits count as one connection. An IPv6 customer gets at least a /64 block of addresses and
 * can use a new one for each request, so the whole block counts as one. IPv4 addresses stay as they are.
 */
export function connectionKey(ip = '') {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  const address = ip.split('%')[0];
  if (!isIPv6(address)) return ip;
  const [head, tail] = address.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  // Two groups hold an IPv4 address written with dots at the end.
  const length = (groups) => groups.length + (groups.at(-1)?.includes('.') ? 1 : 0);
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - length(left) - length(right))).fill('0'), ...right];
  return `${groups.slice(0, 4).map((group) => Number.parseInt(group, 16).toString(16)).join(':')}::/64`;
}
