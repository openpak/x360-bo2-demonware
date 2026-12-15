export enum XOnlineNatType {
  UNKNOWN = 0,
  OPEN = 1,
  MODERATE = 2,
  STRICT = 3,
}

export function normalizeNatType(value?: number | string | null): XOnlineNatType {
  if (typeof value === 'number') {
    if (
      value === XOnlineNatType.OPEN ||
      value === XOnlineNatType.MODERATE ||
      value === XOnlineNatType.STRICT
    ) {
      return value;
    }
    return XOnlineNatType.UNKNOWN;
  }
  if (typeof value === 'string') {
    switch (value.trim().toLowerCase()) {
      case '1':
      case 'open':
        return XOnlineNatType.OPEN;
      case '2':
      case 'moderate':
        return XOnlineNatType.MODERATE;
      case '3':
      case 'strict':
        return XOnlineNatType.STRICT;
      default:
        return XOnlineNatType.UNKNOWN;
    }
  }
  return XOnlineNatType.UNKNOWN;
}

export function normalizeIpv4(raw?: string | null): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  let s = raw.trim();
  if (!s) return undefined;
  if (s.startsWith('::ffff:')) {
    s = s.slice(7);
  }
  if (s === '0.0.0.0' || s === '::') return undefined;
  return s;
}

function parseIpv4Octets(ip?: string): [number, number, number, number] | null {
  if (!ip) return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

function isPrivateIpv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    a === 127
  );
}

function sameSubnet24(
  a: [number, number, number, number],
  b: [number, number, number, number],
): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

export function isSameLan(
  hostPublicIp?: string,
  clientPublicIp?: string,
  hostLocalIp?: string,
  clientLocalIp?: string,
): boolean {
  const hPub = normalizeIpv4(hostPublicIp);
  const cPub = normalizeIpv4(clientPublicIp);
  const hLan = normalizeIpv4(hostLocalIp);
  const cLan = normalizeIpv4(clientLocalIp);

  if (hPub && cPub && hPub === cPub) {
    if (hLan && cLan) {
      if (hLan === cLan) return true;
      const hOct = parseIpv4Octets(hLan);
      const cOct = parseIpv4Octets(cLan);
      return Boolean(hOct && cOct && sameSubnet24(hOct, cOct));
    }
    if (!hLan && !cLan) return true;
    return false;
  }

  const hPubOct = parseIpv4Octets(hPub);
  const cPubOct = parseIpv4Octets(cPub);
  if (
    hPubOct &&
    cPubOct &&
    isPrivateIpv4(hPubOct) &&
    isPrivateIpv4(cPubOct) &&
    sameSubnet24(hPubOct, cPubOct)
  ) {
    return true;
  }

  return false;
}

export function isNatCompatible(
  hostNat?: number | string | null,
  clientNat?: number | string | null,
  sameLan = false,
): boolean {
  if (sameLan) return true;
  const h = normalizeNatType(hostNat);
  const c = normalizeNatType(clientNat);
  if (h === XOnlineNatType.UNKNOWN || c === XOnlineNatType.UNKNOWN) {
    return true;
  }
  if (
    h === XOnlineNatType.STRICT &&
    (c === XOnlineNatType.MODERATE || c === XOnlineNatType.STRICT)
  ) {
    return false;
  }
  if (
    c === XOnlineNatType.STRICT &&
    (h === XOnlineNatType.MODERATE || h === XOnlineNatType.STRICT)
  ) {
    return false;
  }
  return true;
}
