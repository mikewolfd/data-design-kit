/** Tells an address on the public web from one inside a private network, which a catalog must not lead us to. */

/** An IPv6 address as eight numbers. A URL has already checked it and written an IPv4 tail in hex. */
function groupsOf(host: string): number[] | undefined {
  if (!host.includes(':')) return undefined;
  const [start = [], end] = host
    .split('::')
    .map((half) => (half ? half.split(':').map((part) => parseInt(part, 16)) : []));
  return end ? [...start, ...Array<number>(8 - start.length - end.length).fill(0), ...end] : start;
}

/** The IPv4 address that this one is or leads to. IPv6 has several ways to write one inside its own. */
function ipv4Of(host: string): number[] | undefined {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return host.split('.').map(Number);
  const groups = groupsOf(host);
  if (!groups) return undefined;
  const inside = (high: number, low: number) => [high >> 8, high & 255, low >> 8, low & 255];
  const blank = (from: number, to: number) => groups.slice(from, to).every((part) => !part);
  const mapped = blank(0, 5) && [0, 0xffff].includes(groups[5]!);
  const translated =
    (groups[0] === 0x64 && groups[1] === 0xff9b) || (blank(0, 4) && groups[4] === 0xffff);
  if (mapped || translated) return inside(groups[6]!, groups[7]!);
  return groups[0] === 0x2002 ? inside(groups[1]!, groups[2]!) : undefined;
}

/** The host without the brackets of IPv6 or the dot that can end a full name. */
export const plainHost = ({ hostname }: URL): string =>
  hostname.toLowerCase().replace(/^\[|\]$|\.$/g, '');

export const isLoopbackHost = (host: string): boolean =>
  /^(?:.+\.)?localhost$/.test(host) || host === '::1' || ipv4Of(host)?.[0] === 127;

/** Private, link-local, shared and unset addresses. This machine's own are told by `isLoopbackHost`. */
export function isPrivateHost(host: string): boolean {
  if (isLoopbackHost(host)) return false;
  if (/(?:^|\.)internal$/.test(host)) return true;
  const [a, b = 0] = ipv4Of(host) ?? [];
  if (a !== undefined)
    return (
      a === 0 ||
      a === 10 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  const [first = 0] = groupsOf(host) ?? [];
  /* fc00::/7 and fe80::/10. */
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}
