import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  getClientIp,
  parseTrustedProxyCount,
  rateLimitIpKey,
} from "@/lib/net/client-ip";

function makeHeaders(values: Record<string, string>) {
  return new Headers(values);
}

describe("getClientIp", () => {
  it("uses the trusted hop from the right side of X-Forwarded-For", () => {
    expect(
      getClientIp(
        makeHeaders({
          "x-forwarded-for": "spoofed-client, trusted-proxy-ip",
        }),
        1
      )
    ).toBe("trusted-proxy-ip");
  });

  it("supports more than one trusted proxy hop", () => {
    expect(
      getClientIp(
        makeHeaders({
          "x-forwarded-for": "spoofed-client, edge-proxy, ingress-proxy",
        }),
        2
      )
    ).toBe("edge-proxy");
  });

  // The client can write X-Real-IP, and every proxy in front appends to
  // X-Forwarded-For. With fewer hops than trusted proxies, no hop is trusted:
  // the request goes to the shared unknown bucket.
  it("returns unknown with fewer hops than trusted proxies, whatever x-real-ip says", () => {
    expect(
      getClientIp(
        makeHeaders({
          "x-forwarded-for": "203.0.113.7",
          "x-real-ip": "10.0.0.8",
        }),
        2
      )
    ).toBe("unknown");
  });

  it("returns unknown when X-Forwarded-For is missing, whatever x-real-ip says", () => {
    expect(
      getClientIp(
        makeHeaders({
          "x-real-ip": "10.0.0.8",
        }),
        1
      )
    ).toBe("unknown");
  });

  it("returns unknown when neither header is available", () => {
    expect(getClientIp(makeHeaders({}), 1)).toBe("unknown");
  });
});

describe("rateLimitIpKey", () => {
  it("keeps a whole IPv4 address", () => {
    expect(rateLimitIpKey("192.0.2.10")).toBe("192.0.2.10");
  });

  it.each(["::ffff:192.0.2.10", "::ffff:c000:20a", "0:0:0:0:0:FFFF:C000:020A"])(
    "reads the IPv4-mapped address %s as its IPv4 address",
    (ip) => {
      expect(rateLimitIpKey(ip)).toBe("192.0.2.10");
    }
  );

  it("keeps two distinct IPv4 addresses apart", () => {
    expect(rateLimitIpKey("192.0.2.10")).not.toBe(rateLimitIpKey("192.0.2.11"));
  });

  it("puts every address of one IPv6 /64 under one key", () => {
    const short = rateLimitIpKey("2001:db8:1:2:3:4:5:6");
    const padded = rateLimitIpKey("2001:0db8:0001:0002:ffff::1");

    expect(short).toBe("2001:db8:1:2::/64");
    expect(padded).toBe(short);
  });

  it("keeps two IPv6 /64 networks apart", () => {
    expect(rateLimitIpKey("2001:db8:1:2::1")).not.toBe(
      rateLimitIpKey("2001:db8:1:3::1")
    );
  });

  it("reads an IPv6 address with a dotted IPv4 tail", () => {
    expect(rateLimitIpKey("2001:db8:1:2::192.0.2.10")).toBe("2001:db8:1:2::/64");
  });

  // Behind a translator on the well-known NAT64 prefix (RFC 6052), every IPv4
  // client arrives as `64:ff9b::a.b.c.d`. One /64 key would put them all in
  // one bucket.
  it.each([
    ["dotted", "64:ff9b::192.0.2.10"],
    ["hex", "64:ff9b::c000:20a"],
  ])("keys a %s NAT64 address on its IPv4 address", (_label, ip) => {
    expect(rateLimitIpKey(ip)).toBe("192.0.2.10");
  });

  it.each([
    ["a word", "evil"],
    ["an octet over 255", "999.1.1.1"],
    ["the getClientIp fallback", "unknown"],
    ["a 10 000-character string", "x".repeat(10_000)],
    ["an empty string", ""],
    ["three octets", "192.0.2"],
    ["five octets", "192.0.2.10.1"],
    ["an octet with a leading zero", "192.0.2.010"],
    ["two :: in one address", "2001:db8::1::2"],
    ["nine IPv6 groups", "2001:db8:1:2:3:4:5:6:7"],
    ["seven IPv6 groups without ::", "2001:db8:1:2:3:4:5"],
    ["a five-digit IPv6 group", "2001:db8:12345::1"],
    ["a single leading colon", ":2001:db8::1"],
    ["an IPv4 head before ::", "192.0.2.10::1"],
    ["an IPv4 address with an empty port", "192.0.2.10:"],
    ["a bracketed address with an empty port", "[2001:db8::1]:"],
    ["a bracketed word with a port", "[evil]:443"],
    ["a bracketed IPv4 address", "[192.0.2.10]:443"],
    ["a zone on an IPv4 address", "192.0.2.10%eth0"],
    ["a zone with a colon on an IPv4 address", "192.0.2.10%eth0:80"],
    ["a bracketed IPv4 address with a zone that holds a colon", "[192.0.2.10%x:]"],
    ["a port with six digits", "192.0.2.10:123456"],
  ])("puts %s under the shared invalid key", (_label, ip) => {
    expect(rateLimitIpKey(ip)).toBe("invalid");
  });

  // Some proxies write the hop with the client's port, or an IPv6 zone. The
  // port changes on every connection; without this, every client behind such
  // a proxy would share the one invalid bucket.
  it.each([
    ["an IPv4 address with a port", "203.0.113.7:51234", "203.0.113.7"],
    ["a bracketed IPv6 address with a port", "[2001:db8:1:2::1]:443", "2001:db8:1:2::/64"],
    ["a bracketed IPv6 address", "[2001:db8:1:2::1]", "2001:db8:1:2::/64"],
    ["an IPv6 address with a zone", "fe80::1%eth0", "fe80:0:0:0::/64"],
    ["a bracketed IPv6 address with a zone and a port", "[fe80::1%25eth0]:443", "fe80:0:0:0::/64"],
    ["a bracketed IPv4-mapped address with a port", "[::ffff:192.0.2.10]:443", "192.0.2.10"],
  ])("reads %s as the client address", (_label, ip, key) => {
    expect(rateLimitIpKey(ip)).toBe(key);
  });

  it("gives two ports of one IPv4 address one key", () => {
    expect(rateLimitIpKey("203.0.113.7:51234")).toBe(rateLimitIpKey("203.0.113.7:40001"));
  });

  it("puts 1000 distinct invalid values under one key", () => {
    const keys = new Set(
      Array.from({ length: 1000 }, (_, i) => rateLimitIpKey(`spoofed-${i}`))
    );

    expect([...keys]).toEqual(["invalid"]);
  });

  it.each([
    ["the longest IPv4 address", "255.255.255.255"],
    ["the longest IPv6 network", "ffff:ffff:ffff:ffff::1"],
    ["the longest IPv6 text", "ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255"],
    [
      "the longest bracketed IPv6 text with a port",
      "[ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255]:65535",
    ],
    ["a 10 000-character string", "x".repeat(10_000)],
  ])("bounds the key length for %s", (_label, ip) => {
    expect(rateLimitIpKey(ip).length).toBeLessThanOrEqual(24);
  });

  // The proxy reads this module on every request: it stays a pure parser with
  // no import, Node's `net` module included.
  it("imports no other module", () => {
    const source = readFileSync(
      join(process.cwd(), "src", "lib", "net", "client-ip.ts"),
      "utf8"
    );

    expect(source).not.toMatch(/^\s*import\s/m);
    expect(source).not.toMatch(/\brequire\(/);
  });
});

describe("parseTrustedProxyCount", () => {
  it("parses a valid positive integer", () => {
    expect(parseTrustedProxyCount("3")).toBe(3);
  });

  it.each([undefined, "", "0", "-1", "1.5", "abc"])(
    "defaults to 1 for invalid value %s",
    (raw) => {
      expect(parseTrustedProxyCount(raw)).toBe(1);
    }
  );
});
