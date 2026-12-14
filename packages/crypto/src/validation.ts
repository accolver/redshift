/**
 * Shared Validation for Redshift Slugs
 *
 * Provides unified slug validation and normalization used by both
 * CLI and Web packages. Project IDs, environment names, and other
 * identifiers all follow slug conventions.
 *
 * Rules:
 * - Lowercase letters, numbers, and hyphens only
 * - Cannot start or end with a hyphen
 * - No consecutive hyphens
 * - 1-64 characters
 */

/**
 * Result of a validation check
 */
export interface ValidationResult {
	valid: boolean;
	error?: string;
}

/**
 * Validate a slug identifier.
 *
 * @param slug - The slug string to validate
 * @returns ValidationResult with valid flag and optional error message
 */
export function validateSlug(slug: string): ValidationResult {
	if (!slug) {
		return { valid: false, error: 'Slug cannot be empty' };
	}

	if (slug.length > 64) {
		return { valid: false, error: 'Slug cannot exceed 64 characters' };
	}

	if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(slug)) {
		return {
			valid: false,
			error:
				'Must contain only lowercase letters, numbers, and hyphens, and cannot start or end with a hyphen',
		};
	}

	if (/--/.test(slug)) {
		return { valid: false, error: 'Cannot contain consecutive hyphens' };
	}

	return { valid: true };
}

/**
 * Normalize an arbitrary string into a slug-like format.
 *
 * Lowercases, replaces invalid characters with hyphens, and
 * collapses consecutive hyphens. Does NOT strip leading/trailing
 * hyphens so callers can decide how to handle them.
 *
 * @param input - The raw string to normalize
 * @returns A normalized slug string
 */
export function normalizeSlug(input: string): string {
	return input
		.toLowerCase()
		.replace(/[^a-z0-9-]/g, '-')
		.replace(/-+/g, '-');
}

/**
 * Canonical reserved environment variable names blocked across CLI secret
 * validation, child-process injection, backup restore, and Web Admin saves/imports.
 */
export const RESERVED_SECRET_KEYS = new Set<string>([
	// POSIX shell reserved
	'PATH',
	'HOME',
	'USER',
	'SHELL',
	'PWD',
	'OLDPWD',
	'IFS',
	'PS1',
	'PS2',
	'PS4',
	'BASH_ENV',
	'ENV',
	'SHELLOPTS',
	'ZDOTDIR',
	'CDPATH',
	'PROMPT_COMMAND',
	// Redshift auth variables
	'REDSHIFT_NSEC',
	'REDSHIFT_BUNKER',
	// Dynamic linker & runtime injection variables
	'LD_LIBRARY_PATH',
	'LD_PRELOAD',
	'LD_AUDIT',
	'LD_DEBUG',
	'LD_CONFIG',
	'GLIBC_TUNABLES',
	'GCONV_PATH',
	'DYLD_LIBRARY_PATH',
	'DYLD_INSERT_LIBRARIES',
	'DYLD_FRAMEWORK_PATH',
	'DYLD_FORCE_FLAT_NAMESPACE',
	'DYLD_SHARED_CACHE_DIR',
	'NODE_OPTIONS',
	'NODE_PATH',
	'NODE_EXTRA_CA_CERTS',
	'BUN_OPTIONS',
	'DENO_DIR',
	'PYTHONPATH',
	'PYTHONHOME',
	'PYTHONSTARTUP',
	'PYTHONUSERBASE',
	'PYTHONWARNINGS',
	'RUBYOPT',
	'RUBYLIB',
	'PERL5OPT',
	'PERL5LIB',
	'JAVA_TOOL_OPTIONS',
	'_JAVA_OPTIONS',
	'JDK_JAVA_OPTIONS',
	'GIT_SSH_COMMAND',
	'GIT_EXEC_PATH',
	'COMSPEC',
	'PATHEXT',
]);

const SECRET_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DANGEROUS_PROTOTYPE_KEYS = new Set(['__PROTO__', 'CONSTRUCTOR', 'PROTOTYPE']);
const MAX_SECRET_KEY_LENGTH = 256;
const MAX_SECRET_VALUE_BYTES = 65536;
const validationEncoder = new TextEncoder();

export function isReservedSecretKey(key: string): boolean {
	const canonical = key.toUpperCase();
	return (
		RESERVED_SECRET_KEYS.has(canonical) ||
		DANGEROUS_PROTOTYPE_KEYS.has(canonical) ||
		canonical.startsWith('BASH_FUNC_')
	);
}

export function validateSecretKey(key: string): ValidationResult {
	if (!key) {
		return { valid: false, error: 'Secret key cannot be empty' };
	}

	if (key.length > MAX_SECRET_KEY_LENGTH) {
		return { valid: false, error: 'Secret key cannot exceed 256 characters' };
	}

	if (!SECRET_KEY_PATTERN.test(key)) {
		return {
			valid: false,
			error:
				'Secret key must start with a letter or underscore and contain only letters, numbers, and underscores',
		};
	}

	if (isReservedSecretKey(key)) {
		return {
			valid: false,
			error: `'${key}' is a reserved system variable. Using it may cause unexpected behavior.`,
		};
	}

	return { valid: true };
}

export function validateSecretValue(value: string): ValidationResult {
	if (validationEncoder.encode(value).length > MAX_SECRET_VALUE_BYTES) {
		return { valid: false, error: 'Secret value cannot exceed 64KB' };
	}

	if (value.includes('\0')) {
		return { valid: false, error: 'Secret value cannot contain null bytes' };
	}

	return { valid: true };
}

export function normalizeSecretKey(key: string): string {
	return key.trim().toUpperCase();
}

export function validateEnvironmentSlug(environment: string): ValidationResult {
	const result = validateSlug(environment);
	if (result.valid && environment.length > 32) {
		return { valid: false, error: 'Environment cannot exceed 32 characters' };
	}
	return result;
}
