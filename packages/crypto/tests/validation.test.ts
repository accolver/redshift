/**
 * Validation Function Tests for @redshift/crypto
 */

import { describe, it, expect } from 'bun:test';
import {
	isLocalhostHostname,
	isPrivateOrLinkLocalIpLiteral,
	normalizeSlug,
	validateSecretKey,
	validateSlug,
} from '../src/index';

describe('validateSlug', () => {
	it('accepts valid slugs', () => {
		expect(validateSlug('my-project').valid).toBe(true);
		expect(validateSlug('api').valid).toBe(true);
		expect(validateSlug('dev').valid).toBe(true);
		expect(validateSlug('a1').valid).toBe(true);
	});

	it('rejects empty', () => {
		expect(validateSlug('').valid).toBe(false);
	});

	it('rejects uppercase', () => {
		expect(validateSlug('MyProject').valid).toBe(false);
	});

	it('rejects consecutive hyphens', () => {
		expect(validateSlug('my--project').valid).toBe(false);
	});

	it('enforces max 64 characters', () => {
		expect(validateSlug('a'.repeat(64)).valid).toBe(true);
		expect(validateSlug('a'.repeat(65)).valid).toBe(false);
	});

	it('rejects starting/ending with hyphen', () => {
		expect(validateSlug('-foo').valid).toBe(false);
		expect(validateSlug('foo-').valid).toBe(false);
	});

	it('accepts single character slugs', () => {
		expect(validateSlug('a').valid).toBe(true);
		expect(validateSlug('1').valid).toBe(true);
	});

	it('rejects special characters', () => {
		expect(validateSlug('my_project').valid).toBe(false);
		expect(validateSlug('my project').valid).toBe(false);
		expect(validateSlug('my.project').valid).toBe(false);
	});

	it('returns descriptive error messages', () => {
		const empty = validateSlug('');
		expect(empty.error).toBeDefined();
		expect(empty.error).toContain('empty');

		const tooLong = validateSlug('a'.repeat(65));
		expect(tooLong.error).toBeDefined();
		expect(tooLong.error).toContain('64');

		const badChars = validateSlug('MyProject');
		expect(badChars.error).toBeDefined();
	});
});

describe('normalizeSlug', () => {
	it('lowercases input', () => {
		expect(normalizeSlug('MyProject')).toBe('myproject');
	});

	it('replaces invalid chars with hyphens', () => {
		expect(normalizeSlug('my project!')).toBe('my-project-');
	});

	it('collapses multiple hyphens', () => {
		expect(normalizeSlug('a---b')).toBe('a-b');
	});

	it('preserves valid slugs', () => {
		expect(normalizeSlug('my-project')).toBe('my-project');
	});

	it('handles empty string', () => {
		expect(normalizeSlug('')).toBe('');
	});
});

describe('validateSecretKey', () => {
	it('blocks PATH, HOME, SHELL, LD_PRELOAD, and BASH_FUNC_ keys', () => {
		for (const reserved of [
			'PATH',
			'path',
			'HOME',
			'SHELL',
			'LD_PRELOAD',
			'NODE_OPTIONS',
			'BASH_FUNC_foo',
		]) {
			expect(validateSecretKey(reserved).valid).toBe(false);
		}
		expect(validateSecretKey('DATABASE_URL').valid).toBe(true);
		expect(validateSecretKey('BAD=KEY').valid).toBe(false);
		expect(validateSecretKey('__proto__').valid).toBe(false);
	});
});

describe('isPrivateOrLinkLocalIpLiteral', () => {
	it('blocks IPv4-mapped IPv6, 0.0.0.0/8, CGNAT, loopback, link-local, and ULA', () => {
		for (const blocked of [
			'0.0.0.0',
			'0.1.2.3',
			'10.0.0.1',
			'100.64.0.1',
			'100.127.255.254',
			'127.0.0.1',
			'169.254.169.254',
			'172.16.0.1',
			'192.168.1.1',
			'[::1]',
			'[::]',
			'[::ffff:127.0.0.1]',
			'[::ffff:7f00:1]',
			'[::ffff:a9fe:a9fe]',
			'[::ffff:0:0]',
			'[::ffff:6440:1]',
			'[fc00::1]',
			'[fe80::1]',
			'localhost',
			'sub.localhost',
			'printer.local',
			'metadata.internal',
		]) {
			expect(isPrivateOrLinkLocalIpLiteral(blocked)).toBe(true);
		}
		expect(isPrivateOrLinkLocalIpLiteral('relay.damus.io')).toBe(false);
		expect(isPrivateOrLinkLocalIpLiteral('8.8.8.8')).toBe(false);
		expect(isPrivateOrLinkLocalIpLiteral('[::ffff:808:808]')).toBe(false);
		expect(isLocalhostHostname('[::ffff:7f00:1]')).toBe(true);
		expect(isLocalhostHostname('relay.damus.io')).toBe(false);
	});
});
