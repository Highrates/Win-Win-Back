import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { randomBytes } from 'crypto';
import {
  SUPPORT_VISITOR_JWT_TYP,
  SUPPORT_VISITOR_TOKEN_TTL_SEC,
} from './support-chat.constants';
import type { SupportVisitorJwtPayload } from './support-chat.types';

@Injectable()
export class SupportVisitorService {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  newVisitorId(): string {
    return `v_${randomBytes(16).toString('hex')}`;
  }

  normalizeVisitorId(raw: string | undefined | null): string | null {
    const v = raw?.trim() ?? '';
    if (!v) return null;
    if (!/^v_[a-f0-9]{32}$/i.test(v) && !/^c[a-z0-9]{20,32}$/i.test(v)) {
      // allow cuid-like or our hex form
      if (!/^[a-zA-Z0-9_-]{16,64}$/.test(v)) return null;
    }
    return v.slice(0, 64);
  }

  async mintToken(visitorId: string): Promise<{ token: string; exp: number; visitorId: string }> {
    const vid = this.normalizeVisitorId(visitorId);
    if (!vid) throw new BadRequestException('Некорректный visitorId');
    const payload: SupportVisitorJwtPayload = {
      typ: SUPPORT_VISITOR_JWT_TYP,
      vid,
    };
    const token = await this.jwt.signAsync(payload, {
      expiresIn: SUPPORT_VISITOR_TOKEN_TTL_SEC,
      secret: this.visitorSecret(),
    });
    const exp = Math.floor(Date.now() / 1000) + SUPPORT_VISITOR_TOKEN_TTL_SEC;
    return { token, exp, visitorId: vid };
  }

  verifyToken(raw: string): string {
    try {
      const payload = this.jwt.verify<SupportVisitorJwtPayload & { exp?: number }>(raw, {
        secret: this.visitorSecret(),
      });
      if (payload?.typ !== SUPPORT_VISITOR_JWT_TYP) {
        throw new UnauthorizedException('Неверный тип токена');
      }
      const vid = this.normalizeVisitorId(payload.vid);
      if (!vid) throw new UnauthorizedException('Неверный visitor token');
      return vid;
    } catch {
      throw new UnauthorizedException('Недействительный visitor token');
    }
  }

  private visitorSecret(): string {
    const dedicated = this.config.get<string>('SUPPORT_VISITOR_JWT_SECRET')?.trim();
    if (dedicated) return dedicated;
    const base = this.config.get<string>('JWT_SECRET')?.trim();
    if (!base) throw new Error('JWT_SECRET не задан');
    return `${base}:support-visitor`;
  }
}
