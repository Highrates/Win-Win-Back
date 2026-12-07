import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { UserRole } from '@prisma/client';
import { memoryStorage } from 'multer';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { SupportChatService } from './support-chat.service';
import {
  PostSupportChatMessageDto,
  SupportAssignDto,
  SupportStatusDto,
} from './dto/support-chat.dto';
import { SUPPORT_CHAT_UPLOAD_MAX_FILE_BYTES } from './support-chat.constants';
import type { SupportActor } from './support-chat.types';

const uploadMem = memoryStorage();

@Controller('support-chat/admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.MODERATOR)
export class SupportChatAdminController {
  constructor(private readonly chat: SupportChatService) {}

  private staffActor(user: JwtPayload): SupportActor {
    return { kind: 'user', userId: user.sub, role: user.role };
  }

  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Get('unread-summary')
  async unreadSummary(@CurrentUser() user: JwtPayload) {
    return this.chat.adminUnreadNeedsReplyCount(user.sub, user.role);
  }

  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Get('conversations')
  async list(
    @CurrentUser() user: JwtPayload,
    @Query('status') status?: string,
    @Query('assignee') assignee?: string,
    @Query('q') q?: string,
  ) {
    const st =
      status === 'CLOSED' || status === 'ALL' || status === 'OPEN' ? status : 'OPEN';
    const as =
      assignee === 'mine' || assignee === 'unassigned' || assignee === 'all'
        ? assignee
        : 'all';
    return this.chat.adminList(user.sub, user.role, { status: st, assignee: as, q });
  }

  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Get('conversations/:conversationId')
  async getOne(
    @CurrentUser() user: JwtPayload,
    @Param('conversationId') conversationId: string,
  ) {
    await this.chat.assertStaffCanAccess(user.sub, user.role);
    return { conversation: await this.chat.getConversationOut(conversationId) };
  }

  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Get('conversations/:conversationId/messages')
  async messages(
    @CurrentUser() user: JwtPayload,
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
    return this.chat.listMessages(conversationId, this.staffActor(user), {
      limit: limitParsed,
      beforeMessageId: beforeTrim || cursorTrim || undefined,
    });
  }

  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Post('conversations/:conversationId/messages')
  async post(
    @CurrentUser() user: JwtPayload,
    @Param('conversationId') conversationId: string,
    @Body() dto: PostSupportChatMessageDto,
  ) {
    return this.chat.postMessage(conversationId, this.staffActor(user), dto);
  }

  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Delete('conversations/:conversationId/messages/:messageId')
  async deleteMessage(
    @CurrentUser() user: JwtPayload,
    @Param('conversationId') conversationId: string,
    @Param('messageId') messageId: string,
  ) {
    await this.chat.deleteMessage(conversationId, messageId, this.staffActor(user));
    return { ok: true };
  }

  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Post('conversations/:conversationId/read')
  async read(
    @CurrentUser() user: JwtPayload,
    @Param('conversationId') conversationId: string,
  ) {
    return this.chat.markRead(conversationId, this.staffActor(user));
  }

  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Post('conversations/:conversationId/upload')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: uploadMem,
      limits: { fileSize: SUPPORT_CHAT_UPLOAD_MAX_FILE_BYTES },
    }),
  )
  async upload(
    @CurrentUser() user: JwtPayload,
    @Param('conversationId') conversationId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) throw new BadRequestException('Файл не передан');
    return this.chat.upload(conversationId, this.staffActor(user), file);
  }

  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Patch('conversations/:conversationId/assign')
  async assign(
    @CurrentUser() user: JwtPayload,
    @Param('conversationId') conversationId: string,
    @Body() dto: SupportAssignDto,
  ) {
    return this.chat.assign(conversationId, user.sub, user.role, dto.assigneeStaffUserId);
  }

  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Patch('conversations/:conversationId/status')
  async setStatus(
    @CurrentUser() user: JwtPayload,
    @Param('conversationId') conversationId: string,
    @Body() dto: SupportStatusDto,
  ) {
    return this.chat.setStatus(conversationId, user.sub, user.role, dto.status);
  }

  /** GDPR: полное удаление диалога и объектов вложений. */
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Delete('conversations/:conversationId')
  async erase(
    @CurrentUser() user: JwtPayload,
    @Param('conversationId') conversationId: string,
  ) {
    return this.chat.eraseConversation(conversationId, user.sub, user.role);
  }
}
