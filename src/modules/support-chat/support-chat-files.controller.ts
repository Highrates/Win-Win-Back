import { Controller, Get, Param, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { Public } from '../../common/decorators/public.decorator';
import { SupportActorParam } from '../../common/decorators/support-actor.decorator';
import { SupportActorGuard } from '../../common/guards/support-actor.guard';
import { sendStoredFile } from '../storage/stored-file';
import { PrivateFilesService } from '../private-files/private-files.service';
import type { SupportActor } from './support-chat.types';

/**
 * Вложения SUPPORT-чата для гостя (visitor JWT) и залогиненного участника.
 * Отдельный путь: `GET /files/:ref` требует user JWT.
 */
@Controller('support-chat/files')
export class SupportChatFilesController {
  constructor(private readonly files: PrivateFilesService) {}

  @Public()
  @UseGuards(SupportActorGuard)
  @Get(':ref')
  async file(
    @SupportActorParam() actor: SupportActor,
    @Param('ref') ref: string,
    @Res() res: Response,
  ) {
    const viewer =
      actor.kind === 'visitor'
        ? { visitorId: actor.visitorId }
        : { userId: actor.userId, role: actor.role };
    const file = await this.files.open(viewer, ref);
    sendStoredFile(res, file);
  }
}
