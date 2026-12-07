import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  Param,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { memoryStorage } from 'multer';
import { Public } from '../../common/decorators/public.decorator';
import { SupportActorParam } from '../../common/decorators/support-actor.decorator';
import { SupportActorGuard } from '../../common/guards/support-actor.guard';
import type { SupportActor } from './support-chat.types';
import { SupportChatService } from './support-chat.service';
import { SupportVisitorService } from './support-visitor.service';
import {
  EnsureSupportConversationDto,
  MergeSupportVisitorDto,
  MintVisitorSessionDto,
  PostSupportChatMessageDto,
} from './dto/support-chat.dto';
import { SUPPORT_CHAT_UPLOAD_MAX_FILE_BYTES } from './support-chat.constants';

const uploadMem = memoryStorage();

@Controller('support-chat')
export class SupportChatPublicController {
  constructor(
    private readonly chat: SupportChatService,
    private readonly visitors: SupportVisitorService,
  ) {}

  /**
   * Новая visitor-сессия или refresh того же id.
   * Remint по `visitorId` из тела — только если `Authorization` содержит
   * действующий visitor JWT на этот id (иначе знание id из админки ≠ доступ).
   */
  @Public()
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Post('visitor-session')
  async visitorSession(
    @Body() dto: MintVisitorSessionDto,
    @Headers('authorization') authorization?: string,
  ) {
    const requested = this.visitors.normalizeVisitorId(dto.visitorId);
    if (requested) {
      const raw =
        typeof authorization === 'string'
          ? authorization.replace(/^Bearer\s+/i, '').trim()
          : '';
      if (!raw) {
        throw new BadRequestException(
          'Для remint visitorId нужен Authorization: Bearer <visitor JWT>',
        );
      }
      const fromToken = this.visitors.verifyToken(raw);
      if (fromToken !== requested) {
        throw new ForbiddenException('visitor JWT не совпадает с visitorId');
      }
      return this.visitors.mintToken(requested);
    }
    return this.visitors.mintToken(this.visitors.newVisitorId());
  }

  @Public()
  @UseGuards(SupportActorGuard)
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Get('me')
  async me(@SupportActorParam() actor: SupportActor) {
    const conversation = await this.chat.getMyConversation(actor);
    return { conversation };
  }

  @Public()
  @UseGuards(SupportActorGuard)
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @Post('me')
  async ensureMe(
    @SupportActorParam() actor: SupportActor,
    @Body() dto: EnsureSupportConversationDto,
  ) {
    const conversation = await this.chat.ensureMyConversation(actor, dto);
    return { conversation };
  }

  /**
   * Merge guest → user (BFF после логина).
   * User JWT в Authorization + `visitorToken` (доказательство cookie-сессии).
   * Одного знания visitorId из админки недостаточно.
   */
  @Public()
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @Post('merge-visitor')
  @UseGuards(SupportActorGuard)
  async mergeVisitor(
    @SupportActorParam() actor: SupportActor,
    @Body() body: MergeSupportVisitorDto,
  ) {
    if (actor.kind !== 'user') {
      throw new BadRequestException('Нужен пользовательский JWT');
    }
    const vid = this.visitors.verifyToken(body.visitorToken);
    return this.chat.mergeVisitorToUser(vid, actor.userId);
  }

  @Public()
  @UseGuards(SupportActorGuard)
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Get(':conversationId/messages')
  async messages(
    @SupportActorParam() actor: SupportActor,
    @Param('conversationId') conversationId: string,
    @Query('limit') limitRaw?: string,
    @Query('before') beforeMessageIdRaw?: string,
    @Query('cursor') cursorMessageIdRaw?: string,
  ) {
    let limitParsed: number | undefined;
    if (limitRaw != null && limitRaw.trim() !== '') {
      const n = parseInt(limitRaw, 10);
      if (!Number.isFinite(n)) throw new BadRequestException('limit');
      limitParsed = n;
    }
    const beforeTrim = beforeMessageIdRaw?.trim();
    const cursorTrim = cursorMessageIdRaw?.trim();
    if (beforeTrim && cursorTrim && beforeTrim !== cursorTrim) {
      throw new BadRequestException('Не используйте разные значения параметров before и cursor');
    }
    return this.chat.listMessages(conversationId, actor, {
      limit: limitParsed,
      beforeMessageId: beforeTrim || cursorTrim || undefined,
    });
  }

  @Public()
  @UseGuards(SupportActorGuard)
  @Throttle({ default: { limit: 40, ttl: 60000 } })
  @Post(':conversationId/messages')
  async post(
    @SupportActorParam() actor: SupportActor,
    @Param('conversationId') conversationId: string,
    @Body() dto: PostSupportChatMessageDto,
  ) {
    return this.chat.postMessage(conversationId, actor, dto);
  }

  @Public()
  @UseGuards(SupportActorGuard)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Delete(':conversationId/messages/:messageId')
  async deleteMessage(
    @SupportActorParam() actor: SupportActor,
    @Param('conversationId') conversationId: string,
    @Param('messageId') messageId: string,
  ) {
    await this.chat.deleteMessage(conversationId, messageId, actor);
    return { ok: true };
  }

  @Public()
  @UseGuards(SupportActorGuard)
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Post(':conversationId/read')
  async read(
    @SupportActorParam() actor: SupportActor,
    @Param('conversationId') conversationId: string,
  ) {
    return this.chat.markRead(conversationId, actor);
  }

  @Public()
  @UseGuards(SupportActorGuard)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Post(':conversationId/upload')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: uploadMem,
      limits: { fileSize: SUPPORT_CHAT_UPLOAD_MAX_FILE_BYTES },
    }),
  )
  async upload(
    @SupportActorParam() actor: SupportActor,
    @Param('conversationId') conversationId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) throw new BadRequestException('Файл не передан');
    return this.chat.upload(conversationId, actor, file);
  }
}
