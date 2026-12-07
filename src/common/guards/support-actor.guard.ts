import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { JwtPayload } from '../decorators/current-user.decorator';
import { SupportVisitorService } from '../../modules/support-chat/support-visitor.service';
import type { SupportActor } from '../../modules/support-chat/support-chat.types';

/**
 * Принимает Bearer user JWT **или** visitor JWT (`typ: support_visitor`).
 * Для публичных эндпоинтов support-chat (рядом с `@Public()`).
 */
@Injectable()
export class SupportActorGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly visitors: SupportVisitorService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{
      headers: { authorization?: string };
      supportActor?: SupportActor;
      user?: JwtPayload;
    }>();
    const header = req.headers.authorization;
    const raw =
      typeof header === 'string' ? header.replace(/^Bearer\s+/i, '').trim() : '';
    if (!raw) throw new UnauthorizedException('Нужна авторизация или visitor-сессия');

    try {
      const asUser = this.jwt.verify<JwtPayload>(raw);
      if (asUser?.sub && asUser.role) {
        req.user = asUser;
        req.supportActor = { kind: 'user', userId: asUser.sub, role: asUser.role };
        return true;
      }
    } catch {
      /* try visitor */
    }

    const visitorId = this.visitors.verifyToken(raw);
    req.supportActor = { kind: 'visitor', visitorId };
    return true;
  }
}
