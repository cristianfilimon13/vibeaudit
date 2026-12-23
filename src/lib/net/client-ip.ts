/**
 * Reads the client IP from the trusted proxy hop in X-Forwarded-For.
 *
 * Expected topology:
 * - `trustedProxyCount = 1`: the rightmost XFF entry was added by our edge proxy
 * - `trustedProxyCount = 2`: the second-from-right entry is the last trusted hop
 *
 * Extra leftmost entries are untrusted because the client can spoof them.
 *
 * With fewer hops than trusted proxies, no hop is trusted and the result is
 * `unknown`: every such request shares one rate-limit bucket. X-Real-IP is
 * never read, because the client can write it.
 */
export function getClientIp(
  headers: Pick<Headers, "get">,
  trustedProxyCount: number
): string {
  const forwardedFor = headers.get("x-forwarded-for");
  if (!forwardedFor) return "unknown";

  const hops = forwardedFor
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  if (hops.length < trustedProxyCount) return "unknown";

  return hops[hops.length - trustedProxyCount] ?? "unknown";
}

// The longest valid text is six full IPv6 groups and a dotted IPv4 tail:
// `ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255`. A longer value is invalid
// before any parsing.
const MAX_IP_TEXT_LENGTH = 45;
// The same text in brackets with a port is 53 characters; a link-local address
// with a zone stays well under the bound.
const MAX_HOP_TEXT_LENGTH = 64;
const INVALID_IP_KEY = "invalid";
// A proxy can write the hop with the client's port: `203.0.113.7:51234`, or
// `[2001:db8::1]:443` for IPv6. Only a bracketed IPv6 address takes a port:
// in a bare one, the last `:` group is part of the address.
const IPV4_WITH_PORT = /^([0-9.]+):[0-9]{1,5}$/;
const BRACKETED_WITH_PORT = /^\[([^\]]*)\](?::[0-9]{1,5})?$/;
// No leading zero, so one address has one text form.
const IPV4_OCTET = /^(?:0|[1-9]\d{0,2})$/;
const IPV6_GROUP = /^[0-9a-f]{1,4}$/i;

/**
 * The client part of a per-IP rate-limit key. One client gets one key and one
 * key never grows with the input:
 * - an IPv4-mapped IPv6 address (`::ffff:192.0.2.10`) and an address on the
 *   well-known NAT64 prefix (`64:ff9b::192.0.2.10`) become their IPv4 address;
 * - an IPv4 address keeps all four octets;
 * - an IPv6 address keeps its /64 network (`2001:db8:1:2::/64`), because one
 *   host usually holds the whole /64;
 * - a port (`203.0.113.7:51234`, `[2001:db8::1]:443`) and an IPv6 zone
 *   (`fe80::1%eth0`) are dropped first: neither names another client, and a
 *   port changes on every connection;
 * - every other value is `invalid`, one bucket for all of them.
 *
 * The key is at most 24 characters. A pure parser, with no import, so the
 * proxy can run it on every request.
 */
export function rateLimitIpKey(hop: string): string {
  if (hop.length > MAX_HOP_TEXT_LENGTH) return INVALID_IP_KEY;

  const ip = addressOfHop(hop);
  if (ip === null || ip.length > MAX_IP_TEXT_LENGTH) return INVALID_IP_KEY;

  const ipv4 = parseIpv4(ip);
  if (ipv4) return ipv4.join(".");

  const groups = parseIpv6(ip);
  if (!groups) return INVALID_IP_KEY;

  if (isIpv4Mapped(groups) || isNat64WellKnown(groups)) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join(".");
  }

  const network = groups.slice(0, 4).map((group) => group.toString(16));
  return `${network.join(":")}::/64`;
}

// The address of a hop, without its port or IPv6 zone, or null when the hop
// cannot hold one (brackets around a value with no `:`, a zone on IPv4).
function addressOfHop(hop: string): string | null {
  const ipv4WithPort = IPV4_WITH_PORT.exec(hop);
  if (ipv4WithPort) return ipv4WithPort[1];

  const bracketed = BRACKETED_WITH_PORT.exec(hop);
  const address = bracketed ? bracketed[1] : hop;
  const zone = address.indexOf("%");
  const ip = zone === -1 ? address : address.slice(0, zone);
  // Only IPv6 text takes brackets or a zone. The test reads the text before
  // the zone: a `:` inside the zone makes no address IPv6.
  if ((bracketed || zone !== -1) && !ip.includes(":")) return null;
  return ip;
}

function parseIpv4(text: string): number[] | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;

  const octets: number[] = [];
  for (const part of parts) {
    if (!IPV4_OCTET.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    octets.push(octet);
  }
  return octets;
}

// Parses `a:b:c`, the text on one side of `::`. A dotted IPv4 tail counts as
// two groups and is allowed only as the last part of the address.
function parseIpv6Groups(text: string, allowIpv4Tail: boolean): number[] | null {
  if (text === "") return [];

  const parts = text.split(":");
  const groups: number[] = [];
  for (const [index, part] of parts.entries()) {
    const isLast = index === parts.length - 1;
    if (isLast && allowIpv4Tail && part.includes(".")) {
      const octets = parseIpv4(part);
      if (!octets) return null;
      groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
    } else if (IPV6_GROUP.test(part)) {
      groups.push(parseInt(part, 16));
    } else {
      return null;
    }
  }
  return groups;
}

// Returns the eight 16-bit groups of an IPv6 address, `::` expanded.
function parseIpv6(text: string): number[] | null {
  const halves = text.split("::");
  if (halves.length > 2) return null;

  if (halves.length === 1) {
    const groups = parseIpv6Groups(text, true);
    return groups?.length === 8 ? groups : null;
  }

  const head = parseIpv6Groups(halves[0], false);
  const tail = parseIpv6Groups(halves[1], true);
  // `::` stands for at least one zero group.
  if (!head || !tail || head.length + tail.length > 7) return null;

  const zeros = new Array<number>(8 - head.length - tail.length).fill(0);
  return [...head, ...zeros, ...tail];
}

// `::ffff:a.b.c.d`: five zero groups, then `ffff`, then the IPv4 address.
function isIpv4Mapped(groups: number[]): boolean {
  return groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
}

// `64:ff9b::a.b.c.d`: the well-known NAT64 prefix (RFC 6052), four zero
// groups, then the IPv4 address.
function isNat64WellKnown(groups: number[]): boolean {
  return (
    groups[0] === 0x64 &&
    groups[1] === 0xff9b &&
    groups.slice(2, 6).every((group) => group === 0)
  );
}

/**
 * Parses TRUSTED_PROXY_COUNT from a raw env value, defaulting to 1.
 *
 * Used in the middleware (proxy.ts), which reads `process.env` directly rather
 * than going through `validateEnv()` — that would couple every request's
 * routing to full env validation (incl. the GitHub App PEM decode).
 */
export function parseTrustedProxyCount(raw: string | undefined): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return 1;
  }
  return parsed;
}
