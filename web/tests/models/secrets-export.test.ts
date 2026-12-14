import {
	exportToCsv,
	exportToEnv,
	exportToJson,
	exportToYaml,
	neutralizeCsvFormula,
	parseCsv,
	parseEnv,
	parseJson,
	parseYaml,
} from '$lib/models/secrets-export';
import type { Secret } from '$lib/types/nostr';
import { describe, expect, it } from 'vitest';
import { parse as parseYamlDocument } from 'yaml';

describe('Secrets Export/Import', () => {
	const testSecrets: Secret[] = [
		{ key: 'API_KEY', value: 'sk_test_12345' },
		{ key: 'DATABASE_URL', value: 'postgres://user:pass@localhost:5432/db' },
		{ key: 'DEBUG', value: 'true' },
	];

	describe('exportToEnv', () => {
		it('exports secrets to .env format', () => {
			const result = exportToEnv(testSecrets);
			expect(result).toBe(
				'API_KEY=sk_test_12345\nDATABASE_URL=postgres://user:pass@localhost:5432/db\nDEBUG=true',
			);
		});

		it('handles empty secrets array', () => {
			const result = exportToEnv([]);
			expect(result).toBe('');
		});

		it('escapes values with special characters', () => {
			const secrets: Secret[] = [
				{ key: 'MULTILINE', value: 'line1\nline2' },
				{ key: 'QUOTED', value: 'has "quotes"' },
			];
			const result = exportToEnv(secrets);
			// Values with special chars should be quoted
			expect(result).toContain('MULTILINE="line1\\nline2"');
			expect(result).toContain('QUOTED="has \\"quotes\\""');
		});

		it('handles values with equals signs', () => {
			const secrets: Secret[] = [{ key: 'CONN', value: 'host=localhost;port=5432' }];
			const result = exportToEnv(secrets);
			expect(result).toBe('CONN=host=localhost;port=5432');
		});

		it('round-trips carriage returns, tabs, and edge whitespace', () => {
			const secrets: Secret[] = [
				{ key: 'CR', value: '\r' },
				{ key: 'TAB', value: '\tvalue\t' },
				{ key: 'PADDED', value: ' value ' },
			];
			expect(parseEnv(exportToEnv(secrets))).toEqual(secrets);
		});
	});

	describe('exportToJson', () => {
		it('exports secrets to JSON format', () => {
			const result = exportToJson(testSecrets);
			const parsed = JSON.parse(result);
			expect(parsed).toEqual({
				API_KEY: 'sk_test_12345',
				DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
				DEBUG: 'true',
			});
		});

		it('handles empty secrets array', () => {
			const result = exportToJson([]);
			expect(JSON.parse(result)).toEqual({});
		});

		it('produces formatted JSON with indentation', () => {
			const result = exportToJson(testSecrets);
			expect(result).toContain('\n'); // Should be prettified
		});
	});

	describe('exportToYaml', () => {
		it('exports secrets to YAML format', () => {
			const result = exportToYaml(testSecrets);
			expect(result).toContain('API_KEY: "sk_test_12345"');
			// URLs with colons get quoted
			expect(result).toContain('DATABASE_URL: "postgres://user:pass@localhost:5432/db"');
			expect(result).toContain('DEBUG: "true"');
		});

		it('handles empty secrets array', () => {
			const result = exportToYaml([]);
			expect(result).toBe('');
		});

		it('quotes every value to preserve string semantics', () => {
			const secrets: Secret[] = [
				{ key: 'BOOL', value: 'true' },
				{ key: 'NUM', value: '123' },
				{ key: 'STR', value: 'hello' },
			];
			const result = exportToYaml(secrets);
			expect(result).toContain('BOOL: "true"');
			expect(result).toContain('NUM: "123"');
			expect(result).toContain('STR: "hello"');
		});

		it('handles values with colons', () => {
			const secrets: Secret[] = [{ key: 'URL', value: 'https://example.com' }];
			const result = exportToYaml(secrets);
			expect(result).toContain('URL: "https://example.com"');
		});
	});

	describe('exportToCsv', () => {
		it('exports secrets to CSV format with headers', () => {
			const result = exportToCsv(testSecrets);
			const lines = result.split('\n');
			expect(lines[0]).toBe('key,value');
			expect(lines[1]).toBe('API_KEY,sk_test_12345');
		});

		it('handles empty secrets array', () => {
			const result = exportToCsv([]);
			expect(result).toBe('key,value');
		});

		it('quotes values with commas', () => {
			const secrets: Secret[] = [{ key: 'LIST', value: 'a,b,c' }];
			const result = exportToCsv(secrets);
			expect(result).toContain('LIST,"a,b,c"');
		});

		it('escapes quotes in values', () => {
			const secrets: Secret[] = [{ key: 'QUOTED', value: 'say "hello"' }];
			const result = exportToCsv(secrets);
			expect(result).toContain('QUOTED,"say ""hello"""');
		});
	});

	describe('parseEnv', () => {
		it('parses .env format', () => {
			const input = 'API_KEY=sk_test_12345\nDATABASE_URL=postgres://localhost';
			const result = parseEnv(input);
			expect(result).toEqual([
				{ key: 'API_KEY', value: 'sk_test_12345' },
				{ key: 'DATABASE_URL', value: 'postgres://localhost' },
			]);
		});

		it('handles empty input', () => {
			expect(parseEnv('')).toEqual([]);
		});

		it('handles comments', () => {
			const input = '# Comment\nAPI_KEY=value\n# Another comment';
			const result = parseEnv(input);
			expect(result).toEqual([{ key: 'API_KEY', value: 'value' }]);
		});

		it('handles quoted values', () => {
			const input = 'KEY="value with spaces"\nKEY2=\'single quotes\'';
			const result = parseEnv(input);
			expect(result).toEqual([
				{ key: 'KEY', value: 'value with spaces' },
				{ key: 'KEY2', value: 'single quotes' },
			]);
		});

		it('handles escaped newlines in quoted values', () => {
			const input = 'MULTILINE="line1\\nline2"';
			const result = parseEnv(input);
			expect(result).toEqual([{ key: 'MULTILINE', value: 'line1\nline2' }]);
		});

		it('handles values with equals signs', () => {
			const input = 'CONN=host=localhost;port=5432';
			const result = parseEnv(input);
			expect(result).toEqual([{ key: 'CONN', value: 'host=localhost;port=5432' }]);
		});

		it('handles empty values', () => {
			const input = 'EMPTY=';
			const result = parseEnv(input);
			expect(result).toEqual([{ key: 'EMPTY', value: '' }]);
		});

		it('trims whitespace around keys and values', () => {
			const input = '  KEY  =  value  ';
			const result = parseEnv(input);
			expect(result).toEqual([{ key: 'KEY', value: 'value' }]);
		});

		it('skips empty lines', () => {
			const input = 'KEY1=value1\n\n\nKEY2=value2';
			const result = parseEnv(input);
			expect(result).toHaveLength(2);
		});

		it('handles export prefix', () => {
			const input = 'export API_KEY=value';
			const result = parseEnv(input);
			expect(result).toEqual([{ key: 'API_KEY', value: 'value' }]);
		});
	});

	describe('parseJson', () => {
		it('parses JSON object format', () => {
			const input = '{"API_KEY": "sk_test_12345", "DEBUG": "true"}';
			const result = parseJson(input);
			expect(result).toEqual([
				{ key: 'API_KEY', value: 'sk_test_12345' },
				{ key: 'DEBUG', value: 'true' },
			]);
		});

		it('handles empty object', () => {
			expect(parseJson('{}')).toEqual([]);
		});

		it('converts non-string values to strings', () => {
			const input = '{"NUM": 123, "BOOL": true, "NULL": null}';
			const result = parseJson(input);
			expect(result).toEqual([
				{ key: 'NUM', value: '123' },
				{ key: 'BOOL', value: 'true' },
				{ key: 'NULL', value: 'null' },
			]);
		});

		it('throws on invalid JSON', () => {
			expect(() => parseJson('not json')).toThrow();
		});

		it('throws on array input', () => {
			expect(() => parseJson('[]')).toThrow('Expected JSON object');
		});
	});

	describe('parseYaml', () => {
		it('parses YAML format', () => {
			const input = 'API_KEY: sk_test_12345\nDEBUG: true';
			const result = parseYaml(input);
			expect(result).toEqual([
				{ key: 'API_KEY', value: 'sk_test_12345' },
				{ key: 'DEBUG', value: 'true' },
			]);
		});

		it('handles empty input', () => {
			expect(parseYaml('')).toEqual([]);
		});

		it('handles quoted strings', () => {
			const input = 'KEY: "quoted value"\nKEY2: \'single quoted\'';
			const result = parseYaml(input);
			expect(result).toEqual([
				{ key: 'KEY', value: 'quoted value' },
				{ key: 'KEY2', value: 'single quoted' },
			]);
		});

		it('handles comments', () => {
			const input = '# Comment\nKEY: value # inline comment';
			const result = parseYaml(input);
			expect(result).toEqual([{ key: 'KEY', value: 'value' }]);
		});

		it('converts numbers and booleans to strings', () => {
			const input = 'NUM: 123\nBOOL: false';
			const result = parseYaml(input);
			expect(result).toEqual([
				{ key: 'NUM', value: '123' },
				{ key: 'BOOL', value: 'false' },
			]);
		});
	});

	describe('parseCsv', () => {
		it('parses CSV with headers', () => {
			const input = 'key,value\nAPI_KEY,sk_test_12345\nDEBUG,true';
			const result = parseCsv(input);
			expect(result).toEqual([
				{ key: 'API_KEY', value: 'sk_test_12345' },
				{ key: 'DEBUG', value: 'true' },
			]);
		});

		it('handles empty CSV (headers only)', () => {
			expect(parseCsv('key,value')).toEqual([]);
		});

		it('handles quoted values with commas', () => {
			const input = 'key,value\nLIST,"a,b,c"';
			const result = parseCsv(input);
			expect(result).toEqual([{ key: 'LIST', value: 'a,b,c' }]);
		});

		it('handles escaped quotes', () => {
			const input = 'key,value\nQUOTED,"say ""hello"""';
			const result = parseCsv(input);
			expect(result).toEqual([{ key: 'QUOTED', value: 'say "hello"' }]);
		});

		it('throws on missing headers', () => {
			expect(() => parseCsv('')).toThrow('Invalid CSV');
		});

		it('rejects bytes after a closing quote and excess columns', () => {
			expect(() => parseCsv('key,value\n"KEY"junk,value')).toThrow('closing quote');
			expect(() => parseCsv('key,value\nKEY,value,extra')).toThrow('exactly two fields');
		});

		it('handles CRLF line endings', () => {
			const input = 'key,value\r\nAPI_KEY,value\r\n';
			const result = parseCsv(input);
			expect(result).toEqual([{ key: 'API_KEY', value: 'value' }]);
		});
	});

	describe('round-trip consistency', () => {
		it('env format round-trips correctly', () => {
			const exported = exportToEnv(testSecrets);
			const imported = parseEnv(exported);
			expect(imported).toEqual(testSecrets);
		});

		it('json format round-trips correctly', () => {
			const exported = exportToJson(testSecrets);
			const imported = parseJson(exported);
			expect(imported).toEqual(testSecrets);
		});

		it('yaml format round-trips correctly', () => {
			const exported = exportToYaml(testSecrets);
			const imported = parseYaml(exported);
			expect(imported).toEqual(testSecrets);
		});

		it('yaml preserves whitespace, quotes, and reserved YAML scalars', () => {
			const secrets: Secret[] = [
				{ key: 'EMPTY', value: '' },
				{ key: 'SPACE', value: ' ' },
				{ key: 'PADDED', value: ' value ' },
				{ key: 'DOUBLE_QUOTE', value: '"' },
				{ key: 'SINGLE_QUOTE', value: "'" },
				{ key: 'NULL_MARKER', value: '~' },
				{ key: 'COLLECTION', value: '[a]' },
				{ key: 'SEQUENCE', value: '- item' },
				{ key: 'ALIAS', value: '*anchor' },
				{ key: 'DIRECTIVE', value: '%value' },
				{ key: 'RESERVED_AT', value: '@value' },
				{ key: 'RESERVED_TICK', value: '`value' },
				{ key: 'BLOCK_LITERAL', value: '|' },
				{ key: 'BLOCK_FOLDED', value: '>' },
			];
			const exported = exportToYaml(secrets);
			expect(parseYaml(exported)).toEqual(secrets);
			expect(parseYamlDocument(exported)).toEqual(
				Object.fromEntries(secrets.map(({ key, value }) => [key, value])),
			);
		});

		it('csv format round-trips correctly', () => {
			const exported = exportToCsv(testSecrets);
			const imported = parseCsv(exported);
			expect(imported).toEqual(testSecrets);
		});

		it('csv preserves quotes and every in-field line-ending byte', () => {
			const secrets: Secret[] = [
				{ key: 'QUOTES', value: '""' },
				{ key: 'MULTILINE', value: 'line one\nline two' },
				{ key: 'CARRIAGE_RETURN', value: 'line one\rline two' },
				{ key: 'CRLF', value: 'line one\r\nline two' },
			];
			expect(parseCsv(exportToCsv(secrets))).toEqual(secrets);
		});

		it('neutralizes spreadsheet formula triggers when requested', () => {
			expect(neutralizeCsvFormula('=CMD()')).toBe("'=CMD()");
			expect(neutralizeCsvFormula('+1+2')).toBe("'+1+2");
			expect(neutralizeCsvFormula('-1+2')).toBe("'-1+2");
			expect(neutralizeCsvFormula('@SUM(A1)')).toBe("'@SUM(A1)");
			expect(neutralizeCsvFormula('safe_value')).toBe('safe_value');
			const csv = exportToCsv(
				[
					{ key: 'FORMULA', value: '=HYPERLINK("http://evil")' },
					{ key: 'SAFE', value: 'ok' },
				],
				{ neutralizeFormulas: true },
			);
			expect(csv).toContain(`FORMULA,"'=HYPERLINK(""http://evil"")"`);
			expect(csv).toContain('SAFE,ok');
		});

		it('neutralizes CSV formulas by default including leading control chars, Unicode whitespace, embedded newlines, and semicolon quoting (F-a1b1ab4ae5)', () => {
			expect(neutralizeCsvFormula('\n=HYPERLINK("http://evil")')).toBe(
				`'\n'=HYPERLINK("http://evil")`,
			);
			expect(neutralizeCsvFormula('\f=1+1')).toBe("'\f=1+1");
			expect(neutralizeCsvFormula('\uFEFF=1+1')).toBe("'\uFEFF=1+1");
			expect(neutralizeCsvFormula('\u00A0+1+1')).toBe("'\u00A0+1+1");
			expect(neutralizeCsvFormula('line1\n=1+1')).toBe("line1\n'=1+1");
			expect(neutralizeCsvFormula('line1\r\n@SUM(A1)')).toBe("line1\r\n'@SUM(A1)");

			// Default exportToCsv neutralizes formulas and quotes semicolons
			const csv = exportToCsv([
				{ key: 'FORMULA', value: '=1+1' },
				{ key: 'SEMICOLON', value: 'x;=HYPERLINK("http://evil")' },
			]);
			expect(csv).toContain("FORMULA,'=1+1");
			expect(csv).toContain('SEMICOLON,"x;=HYPERLINK(""http://evil"")"');
		});

		it('rejects invalid and reserved secret keys across JSON, YAML, CSV, and ENV imports and hardens exports (F-9ed8c9cdab)', () => {
			const badKeys = [
				'A=1\nLD_PRELOAD=/tmp/x.so\nB',
				'PATH',
				'LD_PRELOAD',
				'HOME',
				'BASH_FUNC_x',
				'123BAD',
			];
			for (const badKey of badKeys) {
				expect(() => parseJson(JSON.stringify({ [badKey]: 'val' }))).toThrow();
				expect(() => parseCsv(`key,value\n"${badKey.replace(/"/g, '""')}",val`)).toThrow();
			}
			expect(() => parseYaml('PATH: /evil')).toThrow();
			expect(() => parseYaml('BAD KEY: val')).toThrow();
			expect(() => parseEnv('LD_PRELOAD=/tmp/x.so')).toThrow();
			expect(() => exportToEnv([{ key: 'A=1\nB', value: 'val' }])).toThrow();
			// Non-identifier keys in YAML export are JSON-quoted so they cannot inject YAML syntax
			expect(exportToYaml([{ key: 'A: 1\nB', value: 'val' }])).toBe('"A: 1\\nB": "val"');
		});
	});
});
