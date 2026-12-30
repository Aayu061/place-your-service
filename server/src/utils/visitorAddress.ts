import { isIP } from 'node:net';

/**
 * One visitor's network address in one spelling, for counting: IPv4 as it is (also when it arrives as ::ffff:a.b.c.d or
 * its hex form), IPv6 as its /64 network, because one connection usually owns a whole /64 and can use any address in it.
 * Null for anything that is not an address.
 */
export function visitorAddress(ip: string | undefined): string | null {
  const version = isIP(ip ?? '');
  if (version === 0) return null;
  if (version === 4) return ip!;

  const address = ip!
    .split('%')[0] // a zone id (fe80::1%eth0) names a local interface, not the visitor
    .replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_m, a, b, c, d) => `${(+a * 256 + +b).toString(16)}:${(+c * 256 + +d).toString(16)}`);
  const [head, tail] = address.split('::').map((part) => (part ? part.split(':').map((g) => parseInt(g, 16)) : []));
  const groups = tail ? [...head, ...Array<number>(8 - head.length - tail.length).fill(0), ...tail] : head;

  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join('.');
  }
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64`;
}
