/**
 * Which URLs the server may call at all: an exact allowlist of origins, and no
 * loopback, private or link-local addresses behind an allowlisted host name
 * unless the configuration allows them. Redirects are never followed.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import type { FetchLike } from "plug402";
import type { ServerConfig } from "./config.js";

/** Resolves a host name to all of its addresses. */
export type Lookup = (hostname: string) => Promise<ReadonlyArray<{ readonly address: string; readonly family: number }>>;

export const systemLookup: Lookup = hostname => dnsLookup(hostname, { all: true, verbatim: true });

const BLOCKED = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local (cloud metadata endpoints live here)
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
] as const) {
  BLOCKED.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
  ["2001:db8::", 32], // documentation
  ["2001::", 32], // Teredo
  ["2002::", 16], // 6to4
  ["100::", 64], // discard
] as const) {
  BLOCKED.addSubnet(network, prefix, "ipv6");
}
const NAT64 = new BlockList();
NAT64.addSubnet("64:ff9b::", 96, "ipv6");

/** The eight 16-bit groups of an IPv6 address (a dotted IPv4 tail allowed), or undefined. */
function ipv6Words(address: string): number[] | undefined {
  let text = address;
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number) as [number, number, number, number];
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const parts = text.split("::");
  if (parts.length > 2) return undefined;
  const head = parts[0] ? parts[0].split(":") : [];
  const tail = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  const fill = parts.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return undefined;
  const words = [...head, ...Array<string>(fill).fill("0"), ...tail].map(g => (/^[0-9a-fA-F]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return words.length === 8 && !words.some(Number.isNaN) ? words : undefined;
}

/**
 * True for an address that is not a public unicast address: loopback, private,
 * link-local, carrier-grade NAT, multicast, documentation and similar ranges.
 * IPv4-mapped IPv6 addresses count as their IPv4 address; NAT64 ones too.
 * Anything that does not parse counts as private (refused).
 */
export function isPrivateAddress(address: string): boolean {
  try {
    const family = isIP(address);
    if (family === 4) return BLOCKED.check(address, "ipv4");
    if (family !== 6 || address.includes("%")) return true; // not an address, or a scoped (link-local) one
    if (BLOCKED.check(address, "ipv6")) return true;
    if (NAT64.check(address, "ipv6")) {
      const words = ipv6Words(address);
      if (!words) return true;
      const [hi = 0, lo = 0] = words.slice(6);
      return BLOCKED.check([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join("."), "ipv4");
    }
    return false;
  } catch {
    return true;
  }
}

export type TargetCheck =
  | { readonly ok: true; readonly url: URL }
  | {
      readonly ok: false;
      readonly code: "invalid-url" | "origin-not-allowed" | "private-address" | "dns-failed";
      readonly message: string;
    };

const refuse = (code: Exclude<TargetCheck, { ok: true }>["code"], message: string): TargetCheck => ({ ok: false, code, message });

/**
 * Checks a URL before anything is sent: http(s) only, no credentials in the
 * URL, the origin exactly on the allowlist, and (unless `allowPrivateNetwork`)
 * a host name that resolves only to public addresses. An allowlisted IP
 * literal or `localhost` origin counts as explicitly allowed.
 *
 * The address check runs before the request; the HTTP client resolves the name
 * again when it connects, so a DNS answer that changes in between (DNS
 * rebinding) is not caught. The exact origin allowlist is the main control.
 */
export async function checkTarget(rawUrl: string, config: ServerConfig, lookup: Lookup): Promise<TargetCheck> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return refuse("invalid-url", "not an absolute URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return refuse("invalid-url", "only http: and https: URLs can be fetched");
  if (url.username || url.password) return refuse("invalid-url", "credentials in the URL are not allowed; send them in a header");
  if (!config.origins.includes(url.origin)) {
    return refuse(
      "origin-not-allowed",
      `${url.origin} is not on this server's allowlist of origins (${config.origins.join(", ")}). ` +
        "Nothing was sent. A person can add it to PLUG402_ORIGINS or \"origins\" in the config file and restart the server.",
    );
  }
  const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  if (isIP(host) !== 0 || host === "localhost" || host.endsWith(".localhost")) return { ok: true, url };
  if (config.allowPrivateNetwork) return { ok: true, url };
  let addresses: ReadonlyArray<{ readonly address: string }>;
  try {
    addresses = await lookup(host);
  } catch {
    return refuse("dns-failed", `${host} could not be resolved. Nothing was sent.`);
  }
  if (addresses.length === 0) return refuse("dns-failed", `${host} has no addresses. Nothing was sent.`);
  if (addresses.some(a => isPrivateAddress(a.address))) {
    return refuse(
      "private-address",
      `${host} resolves to a loopback, private or link-local address. Nothing was sent. ` +
        "If that is intended, a person can set \"allowPrivateNetwork\": true in the config file.",
    );
  }
  return { ok: true, url };
}

/**
 * Wraps a fetch so that it only ever calls `origin` (the checked one) and never
 * follows redirects: a 3xx comes back to the caller as it is.
 */
export function guardedFetch(fetchImpl: FetchLike, origin: string): FetchLike {
  return async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).origin !== origin) {
      throw new Error("plug402-mcp: refusing a request to an origin that was not checked");
    }
    return fetchImpl(new Request(request, { redirect: "manual" }));
  };
}
