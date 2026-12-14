// Dependency-free on purpose: the mobile shell bundles it into a WebView.

const OCTET = String.raw`(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)`;
const IPV4 = new RegExp(String.raw`^(${OCTET}\.){3}${OCTET}$`);
const LOCAL_NAME = /^(?:localhost|(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+local(?:host)?)$/;

function isPrivateIpv6(literal: string): boolean {
  // The URL parser validates the literal; without this character set, `::1]/x`
  // would close the bracket early and still parse.
  if (!/^[0-9a-f:.]+$/.test(literal) || !URL.canParse(`http://[${literal}]`)) return false;
  const address = new URL(`http://[${literal}]`).hostname.slice(1, -1);
  return address === "::1" || /^f[cd][0-9a-f]{2}:/.test(address) || /^fe[89ab][0-9a-f]:/.test(address);
}

/**
 * RFC1918 / loopback / ULA / link-local, plus the Tailscale CGNAT range, judged
 * on IP literals: a public name such as 10.evil.com starts like a private
 * address. The only names accepted are the reserved local ones.
 *
 * 100.64/10 is in because a tailnet is, for this feature's purposes, the same
 * trust domain as the LAN: it is how companion mode keeps working in roaming.
 */
export function isPrivateHost(hostname: string): boolean {
  const h = String(hostname ?? "").toLowerCase();
  const bracketed = h.startsWith("[") && h.endsWith("]");
  if (bracketed || h.includes(":")) return isPrivateIpv6(bracketed ? h.slice(1, -1) : h);
  if (LOCAL_NAME.test(h)) return true;
  if (!IPV4.test(h)) return false;
  if (/^127\./.test(h)) return true;
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)) return true;
  return false;
}
