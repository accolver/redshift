import type { Secret } from '$lib/types/nostr';
import {
	formatEnvLine,
	parseEnvFile,
	validateSecretKey,
	validateSecretValue,
} from '@redshift/crypto';

const VALID_EXPORT_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertValidImportSecret(key: string, value: string): void {
	const keyResult = validateSecretKey(key);
	if (!keyResult.valid) {
		throw new Error(`Invalid secret key "${key}": ${keyResult.error ?? 'invalid syntax'}`);
	}
	const valueResult = validateSecretValue(value);
	if (!valueResult.valid) {
		throw new Error(`Invalid secret value for "${key}": ${valueResult.error ?? 'invalid value'}`);
	}
}

function assertValidExportKey(key: string): void {
	if (!VALID_EXPORT_KEY_PATTERN.test(key)) {
		throw new Error(
			`Invalid secret key "${key}": must start with a letter or underscore and contain only letters, numbers, and underscores`,
		);
	}
}

/**
 * Export formats supported by Redshift
 */
export type ExportFormat = 'env' | 'json' | 'yaml' | 'csv';

// =============================================================================
// EXPORT FUNCTIONS
// =============================================================================

/**
 * Check if a value needs quoting in .env format
 */
function envNeedsQuoting(value: string): boolean {
	return (
		value.trim() !== value ||
		value.includes('\n') ||
		value.includes('\r') ||
		value.includes('\t') ||
		value.includes('"') ||
		value.includes("'") ||
		value.includes(' ') ||
		value.includes('#')
	);
}

/**
 * Export secrets to .env format (KEY=VALUE)
 */
export function exportToEnv(secrets: Secret[]): string {
	if (secrets.length === 0) return '';

	return secrets
		.map(({ key, value }) => {
			assertValidExportKey(key);
			return envNeedsQuoting(value) ? formatEnvLine(key, value) : `${key}=${value}`;
		})
		.join('\n');
}

/**
 * Export secrets to JSON format
 */
export function exportToJson(secrets: Secret[]): string {
	const obj: Record<string, string> = {};
	for (const { key, value } of secrets) {
		obj[key] = value;
	}
	return JSON.stringify(obj, null, 2);
}

/**
 * Export secrets to YAML format.
 *
 * JSON string literals are valid YAML double-quoted scalars. Always quoting
 * prevents YAML 1.2 from retyping or interpreting secret bytes such as empty
 * strings, null markers, collection syntax, directives, anchors, and blocks.
 */
export function exportToYaml(secrets: Secret[]): string {
	if (secrets.length === 0) return '';
	return secrets
		.map(({ key, value }) => {
			const safeKey = VALID_EXPORT_KEY_PATTERN.test(key) ? key : JSON.stringify(key);
			return `${safeKey}: ${JSON.stringify(value)}`;
		})
		.join('\n');
}

// Match any leading control character (C0/C1 including \r, \n, \t, \f, \0) or any
// formula trigger (=, +, -, @) preceded by arbitrary Unicode whitespace, BOM, or
// control characters.
const CSV_LEADING_UNSAFE =
	/^[\s\uFEFF\u200B-\u200D\x00-\x1f\x7f-\x9f]*[=+\-@]|^[\x00-\x1f\x7f-\x9f]/;
// Also neutralize formula triggers or control chars immediately following embedded newlines.
const CSV_EMBEDDED_LINE_TRIGGER =
	/(\r\n|\r|\n)([\s\uFEFF\u200B-\u200D\x00-\x1f\x7f-\x9f]*[=+\-@])/g;

export interface CsvExportOptions {
	/**
	 * Prefix cells (and embedded lines) that begin with spreadsheet formula triggers
	 * (=, +, -, @, tab, CR, LF, control characters, or Unicode whitespace before triggers)
	 * with a leading single quote to mitigate CSV/formula injection when opened in
	 * Excel, Google Sheets, or LibreOffice Calc. Defaults to true.
	 */
	neutralizeFormulas?: boolean;
}

/**
 * Neutralize spreadsheet formula triggers and leading control characters in a CSV cell value.
 */
export function neutralizeCsvFormula(value: string): string {
	let safe = value.replace(CSV_EMBEDDED_LINE_TRIGGER, "$1'$2");
	if (CSV_LEADING_UNSAFE.test(safe)) {
		safe = `'${safe}`;
	}
	return safe;
}

/**
 * Escape a CSV value if needed. Quotes commas, semicolons, tabs, quotes, and newlines.
 */
function escapeCsvValue(value: string, options?: CsvExportOptions): string {
	const shouldNeutralize = options?.neutralizeFormulas ?? true;
	const safeValue = shouldNeutralize ? neutralizeCsvFormula(value) : value;
	if (
		safeValue.includes(',') ||
		safeValue.includes(';') ||
		safeValue.includes('\t') ||
		safeValue.includes('"') ||
		safeValue.includes('\n') ||
		safeValue.includes('\r')
	) {
		// Escape quotes by doubling them
		const escaped = safeValue.replace(/"/g, '""');
		return `"${escaped}"`;
	}
	return safeValue;
}

/**
 * Export secrets to CSV format with headers
 */
export function exportToCsv(secrets: Secret[], options?: CsvExportOptions): string {
	const header = 'key,value';
	if (secrets.length === 0) return header;

	const rows = secrets.map(
		({ key, value }) => `${escapeCsvValue(key, options)},${escapeCsvValue(value, options)}`,
	);
	return [header, ...rows].join('\n');
}

// =============================================================================
// PARSE FUNCTIONS
// =============================================================================

/**
 * Parse .env format (KEY=VALUE)
 * Delegates to @redshift/crypto's shared parser for consistent behavior.
 */
export function parseEnv(input: string): Secret[] {
	const parsed = parseEnvFile(input);
	const secrets: Secret[] = [];
	for (const [key, value] of Object.entries(parsed)) {
		assertValidImportSecret(key, value);
		secrets.push({ key, value });
	}
	return secrets;
}

/**
 * Parse JSON format (object with string values)
 */
export function parseJson(input: string): Secret[] {
	const parsed = JSON.parse(input);

	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		throw new Error('Expected JSON object');
	}

	const secrets: Secret[] = [];
	for (const [key, value] of Object.entries(parsed)) {
		const stringValue = value === null ? 'null' : String(value);
		assertValidImportSecret(key, stringValue);
		secrets.push({
			key,
			value: stringValue,
		});
	}

	return secrets;
}

/**
 * Parse YAML format (simple key: value pairs only)
 * Note: This is a simple parser that handles common cases
 */
export function parseYaml(input: string): Secret[] {
	if (!input.trim()) return [];

	const secrets: Secret[] = [];
	const lines = input.split('\n');

	for (const line of lines) {
		const trimmed = line.trim();

		// Skip empty lines and comments
		if (!trimmed || trimmed.startsWith('#')) continue;

		// Find the first colon
		const colonIndex = trimmed.indexOf(':');
		if (colonIndex === -1) continue;

		const key = trimmed.slice(0, colonIndex).trim();
		let value = trimmed.slice(colonIndex + 1).trim();

		// Remove inline comments (but not in quoted strings)
		if (!value.startsWith('"') && !value.startsWith("'")) {
			const commentIndex = value.indexOf('#');
			if (commentIndex !== -1) {
				value = value.slice(0, commentIndex).trim();
			}
		}

		// Handle quoted values. Exported double-quoted values use JSON string
		// escaping, which is also valid for this intentionally small YAML subset.
		if (value.startsWith('"') && value.endsWith('"')) {
			let decoded: unknown;
			try {
				decoded = JSON.parse(value);
			} catch {
				throw new Error(`Invalid YAML string for key ${key}`);
			}
			if (typeof decoded !== 'string') {
				throw new Error(`Invalid YAML string for key ${key}`);
			}
			value = decoded;
		} else if (value.startsWith("'") && value.endsWith("'")) {
			value = value.slice(1, -1);
		}

		if (key) {
			assertValidImportSecret(key, value);
			secrets.push({ key, value });
		}
	}

	return secrets;
}

/**
 * Parse CSV records while preserving commas, quotes, and line breaks inside
 * quoted fields. Quotes are decoded exactly once.
 */
function parseCsvRecords(input: string): string[][] {
	const records: string[][] = [];
	let record: string[] = [];
	let field = '';
	let inQuotes = false;
	let justClosedQuote = false;

	const finishRecord = () => {
		record.push(field);
		if (record.some((value) => value.length > 0)) records.push(record);
		record = [];
		field = '';
		justClosedQuote = false;
	};

	for (let index = 0; index < input.length; index++) {
		const character = input[index];
		if (inQuotes) {
			if (character === '"' && input[index + 1] === '"') {
				field += '"';
				index += 1;
			} else if (character === '"') {
				inQuotes = false;
				justClosedQuote = true;
			} else {
				field += character;
			}
			continue;
		}
		if (justClosedQuote) {
			if (character === ',') {
				record.push(field);
				field = '';
				justClosedQuote = false;
			} else if (character === '\n' || character === '\r') {
				finishRecord();
				if (character === '\r' && input[index + 1] === '\n') index += 1;
			} else {
				throw new Error('Invalid CSV: unexpected byte after closing quote');
			}
			continue;
		}
		if (character === '"') {
			if (field.length > 0) throw new Error('Invalid CSV: unexpected quote');
			inQuotes = true;
		} else if (character === ',') {
			record.push(field);
			field = '';
		} else if (character === '\n' || character === '\r') {
			finishRecord();
			if (character === '\r' && input[index + 1] === '\n') index += 1;
		} else {
			field += character;
		}
	}
	if (inQuotes) throw new Error('Invalid CSV: unterminated quoted field');
	finishRecord();
	return records;
}

/**
 * Parse CSV format with headers (key,value)
 */
export function parseCsv(input: string): Secret[] {
	const records = parseCsvRecords(input);
	if (records.length === 0) {
		throw new Error('Invalid CSV: no content');
	}

	const headers = records[0] ?? [];
	if (
		headers.length !== 2 ||
		headers[0]?.toLowerCase() !== 'key' ||
		headers[1]?.toLowerCase() !== 'value'
	) {
		throw new Error('Invalid CSV: expected headers "key,value"');
	}

	const secrets: Secret[] = [];
	for (const fields of records.slice(1)) {
		if (fields.length !== 2) throw new Error('Invalid CSV: expected exactly two fields');
		const key = fields[0];
		if (key) {
			const value = fields[1] ?? '';
			assertValidImportSecret(key, value);
			secrets.push({ key, value });
		}
	}
	return secrets;
}
