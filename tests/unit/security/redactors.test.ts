import { describe, it, expect } from 'vitest';
import pino from 'pino';
import { Writable } from 'node:stream';
import {
  buildRedactionConfig,
  EGRESS_CONTENT_REDACTION_PATHS,
  fieldNameFromRedactionPath,
  isSensitiveFieldName,
  PII_REDACTION_PATHS,
  REDACTION_ALWAYS_PATHS,
  SENSITIVE_FIELD_NAMES,
} from "../../../src/security/redactors.js";

function makeLogger(level: string) {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString());
      cb();
    }
  });
  const config = buildRedactionConfig(level);
  const logger = pino({ level, redact: config }, stream);
  return { logger, output: () => chunks.join('') };
}

describe('PII redactors', () => {
  it('redacts execution_token at INFO level', () => {
    const { logger, output } = makeLogger('info');
    logger.info({ execution_token: 'super-secret-abc-12345' }, 'callback');
    const out = output();
    expect(out).not.toContain('super-secret-abc-12345');
    expect(out).toContain('[REDACTED]');
  });

  it('redacts nested phone field at INFO level', () => {
    const { logger, output } = makeLogger('info');
    logger.info({ profile: { phone: '+5511999998888', full_name: 'Alice' } }, 'profile');
    const out = output();
    expect(out).not.toContain('5511999998888');
    expect(out).not.toContain('Alice');
  });

  it('keeps PII visible at DEBUG level (debug-friendly path)', () => {
    const { logger, output } = makeLogger('debug');
    logger.debug({ profile: { phone: '+5511999998888' } }, 'debug-trace');
    const out = output();
    expect(out).toContain('5511999998888');
  });

  it('still redacts tokens even at DEBUG', () => {
    const { logger, output } = makeLogger('debug');
    logger.debug({ execution_token: 'tok-debug-1234567890' }, 'debug-trace');
    const out = output();
    expect(out).not.toContain('tok-debug-1234567890');
  });

  it('redactor lists are non-empty', () => {
    expect(PII_REDACTION_PATHS.length).toBeGreaterThan(REDACTION_ALWAYS_PATHS.length);
    expect(REDACTION_ALWAYS_PATHS).toContain('execution_token');
  });

  it('does NOT redact messages.*.content (debugging stays intact)', () => {
    const { logger, output } = makeLogger('info');
    logger.info({ messages: [{ role: 'user', content: 'hello world' }] }, 'pipeline');
    const out = output();
    expect(out).toContain('hello world');
  });

  it('redacts callback.payload.messages.*.content at egress', () => {
    const { logger, output } = makeLogger('info');
    logger.info(
      { callback: { payload: { messages: [{ role: 'user', content: 'leaked-pii-content' }] } } },
      'egress'
    );
    const out = output();
    expect(out).not.toContain('leaked-pii-content');
  });
});
describe('pino redaction paths stay as they are', () => {
  const ALWAYS = [
    'execution_token',
    'executionToken',
    '*.execution_token',
    '*.executionToken',
    '*.token',
    'token',
    'req.headers["x-execution-token"]',
    'res.headers.authorization',
    '*.api_key',
    '*.apiKey',
    'api_key',
    'apiKey',
    '*.password',
    '*.secret',
    '*.OPENAI_API_KEY',
    '*.ANTHROPIC_API_KEY',
    '*.GEMINI_API_KEY',
  ];
  const PII = [
    ...ALWAYS,
    '*.full_name',
    '*.fullName',
    '*.preferred_name',
    '*.preferredName',
    '*.document_number',
    '*.documentNumber',
    '*.phone',
    '*.email',
    '*.address',
    '*.birth_date',
    '*.birthDate',
    '*.customer_name',
    '*.customer_phone',
    '*.customer_email',
    'callback.payload.messages.*.content',
    'callback.payload.response',
  ];

  it('DEBUG and TRACE use the always list, in the same order', () => {
    expect(buildRedactionConfig('debug').paths).toEqual(ALWAYS);
    expect(buildRedactionConfig('trace').paths).toEqual(ALWAYS);
  });

  it('INFO and above use the full list, in the same order', () => {
    expect(buildRedactionConfig('info').paths).toEqual(PII);
    expect(buildRedactionConfig('error').paths).toEqual(PII);
  });

  it('the egress content paths close the full list', () => {
    expect(EGRESS_CONTENT_REDACTION_PATHS).toEqual([
      'callback.payload.messages.*.content',
      'callback.payload.response',
    ]);
    expect(PII_REDACTION_PATHS.slice(-2)).toEqual([...EGRESS_CONTENT_REDACTION_PATHS]);
  });
});

describe('sensitive field names derived from the redaction paths', () => {
  it('every field path in the lists yields a plain field name', () => {
    const fieldPaths = PII_REDACTION_PATHS.filter(
      (p) => !EGRESS_CONTENT_REDACTION_PATHS.includes(p),
    );
    for (const path of fieldPaths) {
      const name = fieldNameFromRedactionPath(path);
      expect(name, `path ${path} yields no field name`).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(SENSITIVE_FIELD_NAMES.has(name as string)).toBe(true);
    }
  });

  it('reads the dotted, wildcard and bracket forms', () => {
    expect(fieldNameFromRedactionPath('execution_token')).toBe('execution_token');
    expect(fieldNameFromRedactionPath('*.apiKey')).toBe('apiKey');
    expect(fieldNameFromRedactionPath('res.headers.authorization')).toBe('authorization');
    expect(fieldNameFromRedactionPath('req.headers["x-execution-token"]')).toBe(
      'x-execution-token',
    );
    expect(fieldNameFromRedactionPath("a['b-c']")).toBe('b-c');
  });

  it('yields nothing for a path it cannot read', () => {
    expect(fieldNameFromRedactionPath('a.*')).toBeUndefined();
    expect(fieldNameFromRedactionPath('a[0]')).toBeUndefined();
    expect(fieldNameFromRedactionPath('')).toBeUndefined();
  });

  it('holds exactly the names of the field paths', () => {
    expect([...SENSITIVE_FIELD_NAMES].sort()).toEqual(
      [
        'execution_token',
        'executionToken',
        'token',
        'x-execution-token',
        'authorization',
        'api_key',
        'apiKey',
        'password',
        'secret',
        'OPENAI_API_KEY',
        'ANTHROPIC_API_KEY',
        'GEMINI_API_KEY',
        'full_name',
        'fullName',
        'preferred_name',
        'preferredName',
        'document_number',
        'documentNumber',
        'phone',
        'email',
        'address',
        'birth_date',
        'birthDate',
        'customer_name',
        'customer_phone',
        'customer_email',
      ].sort(),
    );
  });

  it('leaves the conversation-content names out', () => {
    expect(SENSITIVE_FIELD_NAMES.has('content')).toBe(false);
    expect(SENSITIVE_FIELD_NAMES.has('response')).toBe(false);
    expect(isSensitiveFieldName('content')).toBe(false);
    expect(isSensitiveFieldName('response')).toBe(false);
  });
});

describe('isSensitiveFieldName', () => {
  it('matches without case and across snake, camel and kebab case', () => {
    for (const name of [
      'token',
      'Token',
      'apiKey',
      'api_key',
      'api-key',
      'APIKEY',
      'Authorization',
      'execution_token',
      'executionToken',
      'X-Execution-Token',
      'fullName',
      'full_name',
      'DOCUMENT_NUMBER',
      'openaiApiKey',
    ]) {
      expect(isSensitiveFieldName(name), name).toBe(true);
    }
  });

  it('matches the whole name, never a part of it', () => {
    for (const name of [
      'prompt_tokens',
      'total_tokens',
      'completion_tokens',
      'tokenizer',
      'phone_verified',
      'email_count',
      'content',
      'name',
      '',
    ]) {
      expect(isSensitiveFieldName(name), name).toBe(false);
    }
  });
});
