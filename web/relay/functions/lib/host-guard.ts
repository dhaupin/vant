/**
 * The solo relay edge's hop-target guard, shared by the hop intake and the
 * SSE stream-through so both doors judge a host the same way.
 *
 * The edge is https-only and has no DNS oracle. IP literals are range
 * checked (private, loopback, link-local, metadata and multicast refused).
 * DNS names must be dotted public names: localhost, *.localhost and
 * single-label hosts are refused before any fetch.
 */

import { isPrivateIp, isHardPrivateIp } from "./relay-contract.cjs";

/** True when the host is an IP literal (IPv4 dotted or IPv6 with colons). */
export function isIpLiteralHost(host: string): boolean {
    return /^[0-9a-f:.]+$/i.test(host)
        && (host.indexOf(":") !== -1 || /^[0-9.]+$/.test(host));
}

/** Deprecated IPv6 site-local block fec0::/10: not public-routable, but not in
 *  the contract's ULA/link-local/multicast checks. */
function isSiteLocalIpv6(host: string): boolean {
    const first = host.split(":", 1)[0];
    if (!/^[0-9a-f]{1,4}$/i.test(first)) return false;
    const n = parseInt(first, 16);
    return n >= 0xfec0 && n <= 0xfeff;
}

/** True when the host is an IP literal the edge refuses. */
export function refusedIpLiteral(host: string): boolean {
    return isIpLiteralHost(host) && (isHardPrivateIp(host) || isPrivateIp(host) || isSiteLocalIpv6(host));
}

/** True for a DNS name the edge refuses before any fetch. An IP literal is
 *  never a DNS name: public IPv6 literals have no dot and must stay public. */
export function refusedLocalName(host: string): boolean {
    if (isIpLiteralHost(host)) return false;
    const bare = host.toLowerCase().replace(/\.+$/, "");
    return !bare || !bare.includes(".") || bare === "localhost" || bare.endsWith(".localhost");
}
