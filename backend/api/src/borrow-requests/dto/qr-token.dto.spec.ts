import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { plainToInstance } from 'class-transformer';
import { getMetadataStorage, validate } from 'class-validator';
import { QrTokenDto } from './qr-token.dto.js';
import { HANDOVER_TOKEN_PATTERN } from '../loan-handover-tokens.js';
import { newOpaqueToken } from '../../verification/token.util.js';

const check = (token: unknown) => validate(plainToInstance(QrTokenDto, { token }));

describe('QrTokenDto', () => {
  it('uses the same pattern as the token service', () => {
    const matches = getMetadataStorage()
      .getTargetValidationMetadatas(QrTokenDto, '', true, false)
      .find((m) => m.propertyName === 'token' && m.name === 'matches');
    expect(matches).toBeDefined();
    expect((matches!.constraints[0] as RegExp).source).toBe(HANDOVER_TOKEN_PATTERN.source);
  });

  it('accepts a freshly issued token', async () => {
    expect(await check(newOpaqueToken())).toHaveLength(0);
  });

  it.each([
    ['too short', 'a'.repeat(42)],
    ['too long', 'a'.repeat(44)],
    ['outside base64url', `${'a'.repeat(42)}+`],
    ['an old JWT QR token', 'eyJhbGciOiJIUzI1NiJ9.eyJwdXJwb3NlIjoicGlja3VwIn0.c2ln'],
    ['not a string', 12345],
  ])('rejects %s without echoing the value', async (_label, token) => {
    const errors = await check(token);
    expect(errors.length).toBeGreaterThan(0);
    expect(JSON.stringify(errors.map((e) => e.constraints))).not.toContain(String(token));
  });
});
