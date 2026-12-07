import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import type { SupportActor } from '../../modules/support-chat/support-chat.types';

export const SupportActorParam = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): SupportActor => {
    const request = ctx.switchToHttp().getRequest<{ supportActor?: SupportActor }>();
    const actor = request.supportActor;
    if (!actor) {
      throw new Error('SupportActor missing — ensure SupportActorGuard is applied');
    }
    return actor;
  },
);
