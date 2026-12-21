import dns from "node:dns/promises";
import net from "node:net";

const DNS_CACHE_TTL_MS = 60_000;
const dnsCache = new Map<string, { ips: string[]; expiresAt: number }>();

export function normalizeIp(raw?: string | null): string {
  if (!raw) return "";
  const first = raw.split(",")[0]?.trim() || "";
  if (first.startsWith("::ffff:")) {
    return first.slice(7).toLowerCase();
  }
  return first.toLowerCase();
}

export function sanitizeAllowedIps(entries?: unknown): string[] {
  if (!Array.isArray(entries)) return [];
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const item of entries) {
    const val = String(item ?? "").trim();
    if (!val) continue;
    const key = val.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      clean.push(val);
    }
  }
  return clean;
}

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    num = (num << 8) + octet;
  }
  return num >>> 0;
}

function matchesIpv4Cidr(clientIp: string, cidr: string): boolean {
  const [networkStr, prefixStr] = cidr.split("/");
  if (!networkStr || prefixStr === undefined) return false;
  const prefix = Number(prefixStr);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;

  const clientNum = ipv4ToUint32(clientIp);
  const netNum = ipv4ToUint32(networkStr.trim());
  if (clientNum === null || netNum === null) return false;

  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (clientNum & mask) === (netNum & mask);
}

async function resolveHostnameIps(hostname: string): Promise<string[]> {
  const key = hostname.toLowerCase();
  const cached = dnsCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.ips;
  }
  try {
    const results = await dns.lookup(hostname, { all: true });
    const ips = results.map((r) => normalizeIp(r.address)).filter(Boolean);
    dnsCache.set(key, { ips, expiresAt: Date.now() + DNS_CACHE_TTL_MS });
    return ips;
  } catch {
    dnsCache.set(key, { ips: [], expiresAt: Date.now() + 10_000 });
    return [];
  }
}

export async function matchIpEntry(clientIpRaw: string, entryRaw: string): Promise<boolean> {
  const clientIp = normalizeIp(clientIpRaw);
  const entry = entryRaw.trim();
  if (!clientIp || !entry) return false;

  if (entry.includes("/")) {
    return matchesIpv4Cidr(clientIp, entry);
  }

  const normalizedEntry = normalizeIp(entry);
  if (net.isIP(normalizedEntry) !== 0) {
    return clientIp === normalizedEntry;
  }

  // Treat non-IP entry as a DDNS hostname (e.g. office.duckdns.org)
  if (/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(entry)) {
    const resolved = await resolveHostnameIps(entry);
    return resolved.includes(clientIp);
  }

  return false;
}

export async function findMatchingBranchByIp<
  T extends { allowedIps?: string[] | null },
>(clientIpRaw: string, branches: T[]): Promise<T | null> {
  const clientIp = normalizeIp(clientIpRaw);
  if (!clientIp) return null;

  for (const branch of branches) {
    const allowed = branch.allowedIps ?? [];
    for (const entry of allowed) {
      if (await matchIpEntry(clientIp, entry)) {
        return branch;
      }
    }
  }
  return null;
}
