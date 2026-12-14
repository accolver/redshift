/**
 * Shared Relay URL & SSRF IP-Literal Validation
 *
 * Canonical checks used by both CLI and Web to reject private, link-local,
 * loopback, unspecified, CGNAT, and IPv4-mapped IPv6 relay targets.
 */

function stripBrackets(hostname: string): string {
	return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
	const parts = host.split('.');
	if (parts.length !== 4) return null;
	const octets: number[] = [];
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const value = Number(part);
		if (!Number.isInteger(value) || value < 0 || value > 255) return null;
		octets.push(value);
	}
	return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isNonPublicIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
	if (a === 0) return true; // 0.0.0.0/8 ("this host" / unspecified)
	if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
	if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT RFC 6598)
	if (a === 127) return true; // 127.0.0.0/8 (loopback)
	if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
	if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
	if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
	if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
	if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
	if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmark)
	if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
	if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
	if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast
	return false;
}

/**
 * Expand an IPv6 literal (with optional embedded IPv4 tail) into 8 16-bit hextets.
 * Returns null if the input is not a valid IPv6 literal.
 */
function parseIpv6Hextets(raw: string): number[] | null {
	const host = raw.split('%')[0] ?? '';
	if (!host.includes(':')) return null;

	// Handle embedded dotted-quad IPv4 tail (e.g., ::ffff:127.0.0.1)
	let normalized = host;
	const lastColon = host.lastIndexOf(':');
	const tail = host.slice(lastColon + 1);
	if (tail.includes('.')) {
		const ipv4 = parseIpv4Octets(tail);
		if (!ipv4) return null;
		const hi = ((ipv4[0] << 8) | ipv4[1]).toString(16);
		const lo = ((ipv4[2] << 8) | ipv4[3]).toString(16);
		normalized = `${host.slice(0, lastColon + 1)}${hi}:${lo}`;
	}

	const halves = normalized.split('::');
	if (halves.length > 2) return null;

	const left = halves[0] ? halves[0].split(':') : [];
	const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
	if (halves.length === 1 && left.length !== 8) return null;
	if (halves.length === 2 && left.length + right.length >= 8) return null;

	const missing = 8 - (left.length + right.length);
	const groups =
		halves.length === 2 ? [...left, ...Array<string>(missing).fill('0'), ...right] : left;
	if (groups.length !== 8) return null;

	const hextets: number[] = [];
	for (const group of groups) {
		if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
		hextets.push(Number.parseInt(group, 16));
	}
	return hextets;
}

/**
 * Check whether a hostname represents loopback (localhost, 127.0.0.0/8, ::1,
 * or IPv4-mapped IPv6 loopback ::ffff:127.x.x.x).
 */
export function isLocalhostHostname(hostname: string): boolean {
	const bare = stripBrackets(hostname.trim().toLowerCase());
	if (!bare) return false;
	if (bare === 'localhost' || bare.endsWith('.localhost')) return true;

	const ipv4 = parseIpv4Octets(bare);
	if (ipv4) return ipv4[0] === 127;

	const ipv6 = parseIpv6Hextets(bare);
	if (!ipv6) return false;

	// ::1
	if (
		ipv6[0] === 0 &&
		ipv6[1] === 0 &&
		ipv6[2] === 0 &&
		ipv6[3] === 0 &&
		ipv6[4] === 0 &&
		ipv6[5] === 0 &&
		ipv6[6] === 0 &&
		ipv6[7] === 1
	) {
		return true;
	}

	// ::ffff:127.0.0.0/104
	if (
		ipv6[0] === 0 &&
		ipv6[1] === 0 &&
		ipv6[2] === 0 &&
		ipv6[3] === 0 &&
		ipv6[4] === 0 &&
		ipv6[5] === 0xffff &&
		((ipv6[6]! >> 8) & 0xff) === 127
	) {
		return true;
	}

	return false;
}

/**
 * Returns true if the hostname is a private, link-local, loopback, unspecified,
 * CGNAT, multicast, reserved, NAT64, or IPv4-mapped/compatible IP literal, or
 * a local-only DNS suffix (.local, .internal, .localhost, localhost).
 */
export function isPrivateOrLinkLocalIpLiteral(hostname: string): boolean {
	const bare = stripBrackets(hostname.trim().toLowerCase());
	if (!bare) return true;

	if (
		bare === 'localhost' ||
		bare.endsWith('.localhost') ||
		bare.endsWith('.local') ||
		bare.endsWith('.internal')
	) {
		return true;
	}

	// Reject integer/octal/hex shorthand IPv4 forms if they slip past URL normalization
	if (/^(0x[0-9a-f]+|\d+)$/i.test(bare)) {
		return true;
	}

	const ipv4 = parseIpv4Octets(bare);
	if (ipv4) {
		return isNonPublicIpv4Octets(ipv4[0], ipv4[1], ipv4[2], ipv4[3]);
	}

	if (bare.includes(':')) {
		const ipv6 = parseIpv6Hextets(bare);
		if (!ipv6) return true; // Fail closed on unparseable IPv6 literal

		const [h0, h1, h2, h3, h4, h5, h6, h7] = ipv6 as [
			number,
			number,
			number,
			number,
			number,
			number,
			number,
			number,
		];

		// :: (unspecified) and ::1 (loopback)
		const firstSixZero = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0;
		if (firstSixZero && h6 === 0 && (h7 === 0 || h7 === 1)) return true;

		// ::ffff:0:0/96 (IPv4-mapped IPv6) and ::ffff:0:0:0/96 (IPv4-translated)
		const firstFiveZero = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0;
		if (firstFiveZero && h5 === 0xffff) {
			const a = (h6 >> 8) & 0xff;
			const b = h6 & 0xff;
			const c = (h7 >> 8) & 0xff;
			const d = h7 & 0xff;
			return isNonPublicIpv4Octets(a, b, c, d);
		}
		// Deprecated IPv4-compatible IPv6 (::/96)
		if (firstSixZero) {
			return true;
		}
		// 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
		if (h0 === 0x0064 && h1 === 0xff9b) return true;
		// fc00::/7 (Unique local address)
		if ((h0 & 0xfe00) === 0xfc00) return true;
		// fe80::/10 (Link-local) and fec0::/10 (deprecated site-local)
		if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0) return true;
		// ff00::/8 (Multicast)
		if ((h0 & 0xff00) === 0xff00) return true;
		// 2001:db8::/32 (Documentation)
		if (h0 === 0x2001 && h1 === 0x0db8) return true;
		// 100::/64 (Discard-only)
		if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
	}

	return false;
}
