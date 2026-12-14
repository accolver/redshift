/**
 * Input Validation for CLI Commands
 *
 * L1: Syntax-Linter - Input sanitization and validation
 *
 * Validates user inputs for secrets, projects, and environments
 * to prevent invalid data from reaching the relay or causing errors.
 */

import {
	type ValidationResult,
	isLocalhostHostname,
	normalizeSecretKey as sharedNormalizeSecretKey,
	validateEnvironmentSlug as sharedValidateEnvironmentSlug,
	validateSecretKey as sharedValidateSecretKey,
	validateSecretValue as sharedValidateSecretValue,
	validateSlug as sharedValidateSlug,
} from '@redshift/crypto';
import { ValidationError } from './errors';

export type { ValidationResult };

/**
 * Validate a secret key.
 *
 * Delegates to the canonical validator in @redshift/crypto.
 *
 * @param key - The secret key to validate
 * @returns ValidationResult with valid flag and optional error
 */
export function validateSecretKey(key: string): ValidationResult {
	return sharedValidateSecretKey(key);
}

/**
 * Validate a project identifier.
 *
 * Delegates to shared slug validation from @redshift/crypto.
 *
 * @param projectId - The project identifier to validate
 * @returns ValidationResult with valid flag and optional error
 */
export function validateProjectId(projectId: string): ValidationResult {
	return sharedValidateSlug(projectId);
}

/**
 * Validate an environment name.
 *
 * Delegates to shared environment slug validation from @redshift/crypto.
 *
 * @param environment - The environment name to validate
 * @returns ValidationResult with valid flag and optional error
 */
export function validateEnvironment(environment: string): ValidationResult {
	return sharedValidateEnvironmentSlug(environment);
}

/**
 * Validate a secret value.
 *
 * Delegates to the canonical validator in @redshift/crypto.
 *
 * @param value - The secret value to validate
 * @returns ValidationResult with valid flag and optional error
 */
export function validateSecretValue(value: string): ValidationResult {
	return sharedValidateSecretValue(value);
}

/**
 * Validate relay URL.
 *
 * Rules:
 * - Must be a valid URL
 * - Must use wss:// or ws:// protocol
 * - ws:// only allowed for localhost
 *
 * @param url - The relay URL to validate
 * @returns ValidationResult with valid flag and optional error
 */
export function validateRelayUrl(url: string): ValidationResult {
	if (!url) {
		return { valid: false, error: 'Relay URL cannot be empty' };
	}

	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return { valid: false, error: 'Invalid URL format' };
	}

	if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
		return { valid: false, error: 'Relay URL must use wss:// or ws:// protocol' };
	}

	// ws:// only allowed for localhost
	if (parsed.protocol === 'ws:') {
		if (!isLocalhostHostname(parsed.hostname)) {
			return {
				valid: false,
				error: 'Unencrypted ws:// connections are only allowed for localhost',
			};
		}
	}

	return { valid: true };
}

/**
 * Normalize a secret key to uppercase (environment variable convention).
 * Call this at command boundaries to match web behavior.
 *
 * @param key - The secret key to normalize
 * @returns Trimmed, uppercased key
 */
export function normalizeSecretKey(key: string): string {
	return sharedNormalizeSecretKey(key);
}

/**
 * Redact a secret value for safe display.
 * Always returns a consistent 4-asterisk mask regardless of input.
 *
 * @param _value - The secret value to redact (unused, mask is constant)
 * @returns Redacted string '****'
 */
export function redactValue(_value: string): string {
	return '****';
}

/**
 * Format validation errors for display.
 *
 * @param field - The field name that failed validation
 * @param result - The validation result
 * @returns Formatted error message
 */
export function formatValidationError(field: string, result: ValidationResult): string {
	return `Invalid ${field}: ${result.error}`;
}

/**
 * Validate all inputs and throw on first error.
 *
 * @param validations - Array of [field, value, validator] tuples
 * @throws Error if any validation fails
 */
export function validateAll(
	validations: Array<[string, string, (v: string) => ValidationResult]>,
): void {
	for (const [field, value, validator] of validations) {
		const result = validator(value);
		if (!result.valid) {
			throw new ValidationError(formatValidationError(field, result));
		}
	}
}
