import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ChatConversationKind,
  ChatConversationStatus,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ObjectStorageService } from '../storage/object-storage.service';
import { supportChatObjectPrefix } from './support-chat.constants';

const DAY_MS = 86_400_000;
const DEFAULT_RETENTION_DAYS = 90;

/**
 * Purge SUPPORT по `retentionPurgesAt` + пустые OPEN (без сообщений) старше retention.
 * Также сносит object-prefix (upload без message).
 */
@Injectable()
export class SupportChatRetentionService implements OnModuleInit {
  private readonly logger = new Logger(SupportChatRetentionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: ObjectStorageService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    const sweep = () => {
      void this.purgeExpired().catch((e) =>
        this.logger.error(e instanceof Error ? e.stack : String(e)),
      );
    };
    sweep();
    const t = setInterval(sweep, DAY_MS);
    t.unref?.();
  }

  private retentionDays(): number {
    const raw = this.config.get<string>('SUPPORT_CHAT_RETENTION_DAYS');
    if (raw != null && String(raw).trim() !== '') {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return Math.floor(n);
    }
    return DEFAULT_RETENTION_DAYS;
  }

  async purgeExpired(): Promise<void> {
    try {
      const now = new Date();
      const emptyCutoff = new Date(now.getTime() - this.retentionDays() * DAY_MS);

      // Пустые OPEN без purge-даты — помечаем к удалению (ensure ставит дату; legacy без неё).
      await this.prisma.chatConversation.updateMany({
        where: {
          kind: ChatConversationKind.SUPPORT,
          status: ChatConversationStatus.OPEN,
          retentionPurgesAt: null,
          updatedAt: { lte: emptyCutoff },
          messages: { none: {} },
        },
        data: { retentionPurgesAt: now },
      });

      const expired = await this.prisma.chatConversation.findMany({
        where: {
          kind: ChatConversationKind.SUPPORT,
          retentionPurgesAt: { lte: now },
        },
        select: { id: true },
      });

      for (const conv of expired) {
        await this.wipeConversationStorage(conv.id);
        await this.prisma.chatConversation.delete({ where: { id: conv.id } }).catch(() => undefined);
      }

      if (expired.length) {
        this.logger.log(`support-chat retention: удалено диалогов ${expired.length}`);
      }
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2021') {
        this.logger.warn(
          'support-chat retention пропущен: таблицы чата не в БД (выполните миграции prisma)',
        );
        return;
      }
      throw e;
    }
  }

  /** Вложения из сообщений + orphan uploads под prefix диалога. */
  async wipeConversationStorage(conversationId: string): Promise<void> {
    const conv = await this.prisma.chatConversation.findFirst({
      where: { id: conversationId, kind: ChatConversationKind.SUPPORT },
      include: { messages: { include: { attachments: true } } },
    });
    if (conv) {
      for (const m of conv.messages) {
        for (const a of m.attachments) {
          const key = this.storage.tryPublicUrlToKey(a.fileUrl);
          if (key) await this.storage.removeObjectKey(key).catch(() => undefined);
        }
      }
    }
    const prefix = supportChatObjectPrefix(conversationId);
    const keys = await this.storage.listObjectKeysWithPrefix(prefix).catch(() => [] as string[]);
    for (const key of keys) {
      await this.storage.removeObjectKey(key).catch(() => undefined);
    }
  }
}
