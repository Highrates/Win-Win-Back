import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { describe, expect, it } from 'vitest';
import { SUPPORT_VISITOR_JWT_TYP } from './support-chat.constants';
import { SupportVisitorService } from './support-visitor.service';

describe('SupportVisitorService', () => {
  const jwt = new JwtService({ secret: 'test-jwt' });
  const config = {
    get: (key: string) => (key === 'JWT_SECRET' ? 'test-jwt' : undefined),
  } as ConfigService;
  const visitors = new SupportVisitorService(jwt, config);

  it('mint + verify round-trip', async () => {
    const id = visitors.newVisitorId();
    const { token, visitorId } = await visitors.mintToken(id);
    expect(visitorId).toBe(id);
    expect(visitors.verifyToken(token)).toBe(id);
  });

  it('reject foreign typ / garbage', async () => {
    const bad = await jwt.signAsync({ typ: 'other', vid: 'v_x' }, { secret: 'test-jwt' });
    expect(() => visitors.verifyToken(bad)).toThrow(UnauthorizedException);
    expect(() => visitors.verifyToken('not-a-jwt')).toThrow(UnauthorizedException);
  });

  it('normalizeVisitorId rejects short junk', () => {
    expect(visitors.normalizeVisitorId('ab')).toBeNull();
    expect(visitors.normalizeVisitorId(visitors.newVisitorId())).toMatch(/^v_/);
  });

  it('mintToken rejects empty id', async () => {
    await expect(visitors.mintToken('')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('payload carries support_visitor typ', async () => {
    const id = visitors.newVisitorId();
    const { token } = await visitors.mintToken(id);
    const payload = jwt.verify<{ typ: string; vid: string }>(token, {
      secret: 'test-jwt:support-visitor',
    });
    expect(payload.typ).toBe(SUPPORT_VISITOR_JWT_TYP);
    expect(payload.vid).toBe(id);
  });
});

