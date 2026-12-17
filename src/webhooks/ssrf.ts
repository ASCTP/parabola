import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

export interface DnsLookupAddress {
  address: string;
  family: number;
}

export type DnsLookupFn = (
  hostname: string,
) => Promise<readonly DnsLookupAddress[]>;

export interface WebhookSsrfPolicy {
  /** Allow private, loopback, and link-local destinations (for local development). Default: false. */
  allowPrivateDestinations?: boolean;
  /** Case-insensitive allowlist of hostnames permitted even if they resolve to private addresses. */
  allowedHosts?: readonly string[];
  /** Custom DNS lookup function (defaults to `node:dns/promises` `lookup(host, { all: true })`). */
  lookup?: DnsLookupFn;
}

export class WebhookSsrfError extends Error {
  readonly url: string;
  readonly hostname: string;
  readonly resolvedAddress?: string;

  constructor(url: string, hostname: string, resolvedAddress?: string) {
    super(
      resolvedAddress
        ? `Webhook destination ${url} (${hostname}) resolved to blocked address ${resolvedAddress}`
        : `Webhook destination ${url} (${hostname}) is blocked by SSRF policy`,
    );
    this.name = new.target.name;
    this.url = url;
    this.hostname = hostname;
    this.resolvedAddress = resolvedAddress;
  }
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((segment) => Number(segment));
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

function extractMappedIpv4(ipv6: string): string | undefined {
  const lower = ipv6.toLowerCase();
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (dotted?.[1]) {
    return dotted[1];
  }
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hexMapped?.[1] && hexMapped[2]) {
    const hi = Number.parseInt(hexMapped[1], 16);
    const lo = Number.parseInt(hexMapped[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return undefined;
}

/**
 * Returns true if an IPv4 or IPv6 address (including IPv4-mapped IPv6 forms)
 * falls in a private, loopback, link-local, multicast, or unspecified range.
 */
export function isBlockedIpAddress(rawIp: string): boolean {
  const ip = rawIp.replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const family = isIP(ip);
  if (family === 4) {
    return isBlockedIpv4(ip);
  }
  if (family === 6) {
    const lower = ip.toLowerCase();
    if (lower === "::" || lower === "::1") {
      return true;
    }
    const mapped = extractMappedIpv4(lower);
    if (mapped) {
      return isBlockedIpv4(mapped);
    }
    const firstHextet = lower.split(":")[0] ?? "";
    const firstVal = firstHextet === "" ? 0 : Number.parseInt(firstHextet, 16);
    if ((firstVal & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((firstVal & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((firstVal & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return true;
}

/**
 * Resolve a webhook destination URL and verify every returned IP address is
 * permitted by the SSRF policy. Throws `WebhookSsrfError` if any address is blocked.
 */
export async function assertSafeWebhookDestination(
  urlString: string,
  policy: WebhookSsrfPolicy = {},
): Promise<{ hostname: string; addresses: string[] }> {
  const parsed = new URL(urlString);
  const hostname = parsed.hostname.toLowerCase();
  const bareHost = hostname.replace(/^\[|\]$/g, "");

  if (policy.allowPrivateDestinations) {
    return { hostname: bareHost, addresses: [] };
  }

  const allowed = new Set(
    (policy.allowedHosts ?? []).map((h) => h.toLowerCase()),
  );
  if (allowed.has(bareHost)) {
    return { hostname: bareHost, addresses: [] };
  }

  if (isIP(bareHost) !== 0) {
    if (isBlockedIpAddress(bareHost)) {
      throw new WebhookSsrfError(urlString, bareHost, bareHost);
    }
    return { hostname: bareHost, addresses: [bareHost] };
  }

  const lookupFn: DnsLookupFn =
    policy.lookup ?? ((host) => dnsLookup(host, { all: true }));
  const resolved = await lookupFn(bareHost);
  if (resolved.length === 0) {
    throw new WebhookSsrfError(urlString, bareHost);
  }

  const addresses: string[] = [];
  for (const entry of resolved) {
    if (isBlockedIpAddress(entry.address)) {
      throw new WebhookSsrfError(urlString, bareHost, entry.address);
    }
    addresses.push(entry.address);
  }
  return { hostname: bareHost, addresses };
}
