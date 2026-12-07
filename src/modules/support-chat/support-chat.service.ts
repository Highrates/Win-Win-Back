import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ChatAttachmentKind,
  ChatConversationKind,
  ChatConversationStatus,
  ChatMessageAuthorRole,
  Prisma,
  UserRole,
} from '@prisma/client';
import { randomBytes } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { ObjectStorageService } from '../storage/object-storage.service';
import { isObjectKeyUnderPrefix } from '../storage/private-objects';
import { isInlineStoredFile } from '../storage/stored-file';
import { MailService } from '../auth/mail.service';
import { StaffAccessService } from '../staff/staff-access.service';
import { documentSearchName, isNonMediaDocument } from '../account-documents/document-fields';
import type {
  EnsureSupportConversationDto,
  PostSupportChatMessageDto,
  SupportChatAttachmentRefDto,
} from './dto/support-chat.dto';
import type {
  SupportActor,
  SupportChatMessageOut,
  SupportChatRealtimeEmitter,
  SupportConversationOut,
} from './support-chat.types';
import {
  CHAT_MESSAGES_PAGE_DEFAULT,
  CHAT_MESSAGES_PAGE_MAX,
  SUPPORT_CHAT_ATTACHMENT_REFS_PAYLOAD_MAX_CHARS,
  SUPPORT_CHAT_ATTACHMENTS_MAX,
  SUPPORT_CHAT_DELETE_WITHIN_MS,
  SUPPORT_CHAT_EMAIL_NOTIFY_COOLDOWN_MS,
  SUPPORT_CHAT_POST_BODY_MAX_CHARS,
  supportChatObjectPrefix,
} from './support-chat.constants';

function decodeUploadOriginalName(original: string | undefined | null): string {
  const raw = (original ?? 'file').trim() || 'file';
  if (!/[ÐÑÂâ€]/.test(raw)) return raw.slice(0, 512);
  try {
    const fixed = Buffer.from(raw, 'latin1').toString('utf8');
    if (fixed && !fixed.includes('\ufffd')) return fixed.slice(0, 512);
  } catch {
    /* ignore */
  }
  return raw.slice(0, 512);
}

@Injectable()
export class SupportChatService {
  private readonly logger = new Logger(SupportChatService.name);
  private gateway: SupportChatRealtimeEmitter | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: ObjectStorageService,
    private readonly mail: MailService,
    private readonly config: ConfigService,
    private readonly staffAccess: StaffAccessService,
  ) {}

  registerGateway(g: SupportChatRealtimeEmitter): void {
    this.gateway = g;
  }

  retentionDays(): number {
    const raw = this.config.get<string>('SUPPORT_CHAT_RETENTION_DAYS');
    const n = raw != null && raw !== '' ? Number(raw) : 90;
    return Number.isFinite(n) && n > 0 ? n : 90;
  }

  async assertStaffCanAccess(userId: string, role: string): Promise<void> {
    await this.staffAccess.assertStaffCanAccessSection(userId, role as UserRole, 'support');
  }

  private isStaffRole(role: string): boolean {
    return role === UserRole.ADMIN || role === UserRole.MODERATOR;
  }

  private chatAuthorInclude() {
    return {
      email: true,
      staffDisplayName: true,
      staffAvatarUrl: true,
      profile: { select: { firstName: true, lastName: true, avatarUrl: true } },
    } as const;
  }

  private labelAuthor(
    role: ChatMessageAuthorRole,
    author: {
      staffDisplayName?: string | null;
      email: string | null;
      profile: { firstName: string | null; lastName: string | null } | null;
    } | null,
    contactName?: string | null,
  ): string {
    if (role === ChatMessageAuthorRole.STAFF) {
      return author?.staffDisplayName?.trim() || 'Менеджер Wupapa';
    }
    if (contactName?.trim()) return contactName.trim();
    if (!author) return 'Гость';
    const n = [author.profile?.firstName, author.profile?.lastName]
      .filter((x): x is string => typeof x === 'string' && Boolean(x.trim()))
      .join(' ')
      .trim();
    return n || author.email?.trim() || 'Клиент';
  }

  private attachmentCreateData(
    a: SupportChatAttachmentRefDto,
    ownerUserId: string | null,
    createdAt: Date,
  ) {
    const filename = decodeUploadOriginalName(a.filename).slice(0, 512);
    const mimeType = a.mimeType?.slice(0, 128) ?? null;
    return {
      fileUrl: a.fileUrl,
      filename,
      mimeType,
      kind: a.kind,
      ownerUserId,
      createdAt,
      isDocument: a.kind === ChatAttachmentKind.FILE && isNonMediaDocument(mimeType, filename),
      searchName: documentSearchName(filename),
    };
  }

  private mapMessage(
    m: {
      id: string;
      conversationId: string;
      authorUserId: string | null;
      authorVisitorId: string | null;
      authorRole: ChatMessageAuthorRole;
      body: string;
      deletedAt: Date | null;
      createdAt: Date;
      attachments: {
        id: string;
        fileUrl: string;
        filename: string;
        mimeType: string | null;
        kind: ChatAttachmentKind;
      }[];
      author: {
        email: string | null;
        staffDisplayName: string | null;
        staffAvatarUrl: string | null;
        profile: { firstName: string | null; lastName: string | null; avatarUrl: string | null } | null;
      } | null;
    },
    contactName?: string | null,
  ): SupportChatMessageOut {
    const deleted = !!m.deletedAt;
    const authorLabel = this.labelAuthor(m.authorRole, m.author, contactName);
    const rawAvatar =
      m.authorRole === ChatMessageAuthorRole.STAFF
        ? m.author?.staffAvatarUrl?.trim()
        : m.author?.profile?.avatarUrl?.trim();
    return {
      id: m.id,
      conversationId: m.conversationId,
      authorUserId: m.authorUserId,
      authorVisitorId: m.authorVisitorId,
      authorRole: m.authorRole,
      authorLabel,
      authorAvatarUrl: rawAvatar && rawAvatar.length > 0 ? rawAvatar : null,
      body: deleted ? '' : m.body,
      deletedAt: m.deletedAt ? m.deletedAt.toISOString() : null,
      createdAt: m.createdAt.toISOString(),
      attachments: deleted
        ? []
        : m.attachments.map((a) => ({
            id: a.id,
            filename: a.filename,
            mimeType: a.mimeType,
            kind: a.kind,
            inline: isInlineStoredFile(a.mimeType, a.filename),
          })),
    };
  }

  private normalizeMessagesPageLimit(limitRaw?: number): number {
    if (limitRaw != null && Number.isFinite(limitRaw)) {
      const n = Math.floor(limitRaw);
      return Math.min(CHAT_MESSAGES_PAGE_MAX, Math.max(1, n));
    }
    return CHAT_MESSAGES_PAGE_DEFAULT;
  }

  private assertAttachmentRefsPayloadLimits(
    att: NonNullable<PostSupportChatMessageDto['attachments']>,
  ): void {
    if (att.length > SUPPORT_CHAT_ATTACHMENTS_MAX) {
      throw new BadRequestException(
        `Не более ${SUPPORT_CHAT_ATTACHMENTS_MAX} вложений в одном сообщении`,
      );
    }
    let sum = 0;
    for (const a of att) {
      sum += a.fileUrl.length + a.filename.length + (a.mimeType?.length ?? 0);
    }
    if (sum > SUPPORT_CHAT_ATTACHMENT_REFS_PAYLOAD_MAX_CHARS) {
      throw new BadRequestException('Слишком большой объём ссылок на вложения в сообщении');
    }
  }

  private validateAttachmentKeys(conversationId: string, urls: string[]): void {
    const prefix = supportChatObjectPrefix(conversationId);
    for (const url of urls) {
      const key = this.storage.tryPublicUrlToKey(url);
      // normalize: `prefix/../other/...` не проходит как «свой» ключ
      if (!key || !isObjectKeyUnderPrefix(key, prefix)) {
        throw new BadRequestException('Недопустимый URL вложения');
      }
    }
  }

  /** Только http(s); отсекает javascript:/data: и мусор. */
  private sanitizePageUrl(raw: string | undefined | null): string | null {
    const t = raw?.trim() ?? '';
    if (!t) return null;
    try {
      const u = new URL(t);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      return u.href.slice(0, 2048);
    } catch {
      return null;
    }
  }

  /**
   * «Нужен ответ» / бейдж inbox: по timestamps диалога, не ChatReadState per-operator.
   * Per-staff unread — отдельный срез.
   */
  private needsStaffReply(conv: {
    lastCustomerMessageAt: Date | null;
    lastMessageAt: Date | null;
    status: ChatConversationStatus;
  }): boolean {
    if (conv.status !== ChatConversationStatus.OPEN) return false;
    if (!conv.lastCustomerMessageAt) return false;
    if (!conv.lastMessageAt) return true;
    return conv.lastCustomerMessageAt.getTime() >= conv.lastMessageAt.getTime();
  }

  private mapConversationListItem(
    c: {
      id: string;
      status: ChatConversationStatus;
      contactName: string | null;
      contactEmail: string | null;
      contactPhone: string | null;
      userId: string | null;
      visitorId: string | null;
      assigneeStaffUserId: string | null;
      pageUrl: string | null;
      pageTitle: string | null;
      lastMessageAt: Date | null;
      lastCustomerMessageAt: Date | null;
      createdAt: Date;
      assigneeStaff: { staffDisplayName: string | null; email: string | null } | null;
      messages: { body: string; authorRole: ChatMessageAuthorRole }[];
    },
    opts?: { forCustomer?: boolean },
  ): SupportConversationOut {
    const last = c.messages[0];
    const displayName = c.assigneeStaff?.staffDisplayName?.trim() || null;
    const email = c.assigneeStaff?.email?.trim() || null;
    // Клиенту/гостю не отдаём email assignee — только displayName (админке — displayName || email).
    const assigneeLabel = opts?.forCustomer ? displayName : displayName || email;
    return {
      id: c.id,
      status: c.status,
      contactName: c.contactName,
      contactEmail: c.contactEmail,
      contactPhone: c.contactPhone,
      userId: c.userId,
      visitorId: c.visitorId,
      assigneeStaffUserId: c.assigneeStaffUserId,
      assigneeLabel,
      pageUrl: c.pageUrl,
      pageTitle: c.pageTitle,
      lastMessageAt: c.lastMessageAt?.toISOString() ?? null,
      lastCustomerMessageAt: c.lastCustomerMessageAt?.toISOString() ?? null,
      createdAt: c.createdAt.toISOString(),
      needsStaffReply: this.needsStaffReply(c),
      preview: last?.body?.trim().slice(0, 160) || null,
    };
  }

  async findOpenForActor(actor: SupportActor) {
    if (actor.kind === 'user') {
      return this.prisma.chatConversation.findFirst({
        where: {
          kind: ChatConversationKind.SUPPORT,
          status: ChatConversationStatus.OPEN,
          userId: actor.userId,
          AND: [this.retentionActiveWhere()],
        },
        orderBy: { updatedAt: 'desc' },
      });
    }
    return this.prisma.chatConversation.findFirst({
      where: {
        kind: ChatConversationKind.SUPPORT,
        status: ChatConversationStatus.OPEN,
        visitorId: actor.visitorId,
        AND: [this.retentionActiveWhere()],
      },
      orderBy: { updatedAt: 'desc' },
    });
  }

  private validateGuestContact(dto: EnsureSupportConversationDto): {
    contactName: string;
    contactEmail: string | null;
    contactPhone: string | null;
  } {
    const contactName = dto.contactName?.trim() ?? '';
    if (!contactName) throw new BadRequestException('Укажите имя');
    const contactEmail = dto.contactEmail?.trim().toLowerCase() || null;
    const contactPhone = dto.contactPhone?.trim() || null;
    if (!contactEmail && !contactPhone) {
      throw new BadRequestException('Укажите email или телефон');
    }
    return { contactName, contactEmail, contactPhone };
  }

  async ensureMyConversation(
    actor: SupportActor,
    dto: EnsureSupportConversationDto,
  ): Promise<SupportConversationOut> {
    const existing = await this.findOpenForActor(actor);
    if (existing) {
      const pageUrl = this.sanitizePageUrl(dto.pageUrl) || undefined;
      const pageTitle = dto.pageTitle?.trim().slice(0, 512) || undefined;
      if (pageUrl || pageTitle) {
        await this.prisma.chatConversation.update({
          where: { id: existing.id },
          data: {
            ...(pageUrl ? { pageUrl } : {}),
            ...(pageTitle ? { pageTitle } : {}),
          },
        });
      }
      return this.getConversationOut(existing.id, { forCustomer: true });
    }

    let contactName: string | null = null;
    let contactEmail: string | null = null;
    let contactPhone: string | null = null;

    if (actor.kind === 'visitor') {
      const c = this.validateGuestContact(dto);
      contactName = c.contactName;
      contactEmail = c.contactEmail;
      contactPhone = c.contactPhone;
    } else if (this.isStaffRole(actor.role)) {
      throw new ForbiddenException('Сотрудник создаёт обращения только из админки');
    } else {
      const user = await this.prisma.user.findUnique({
        where: { id: actor.userId },
        select: {
          email: true,
          phone: true,
          profile: { select: { firstName: true, lastName: true } },
        },
      });
      contactName =
        [user?.profile?.firstName, user?.profile?.lastName]
          .filter((x): x is string => !!x?.trim())
          .join(' ')
          .trim() ||
        dto.contactName?.trim() ||
        null;
      contactEmail = user?.email ?? (dto.contactEmail?.trim().toLowerCase() || null);
      contactPhone = user?.phone ?? (dto.contactPhone?.trim() || null);
    }

    const created = await this.prisma.chatConversation.create({
      data: {
        kind: ChatConversationKind.SUPPORT,
        status: ChatConversationStatus.OPEN,
        userId: actor.kind === 'user' ? actor.userId : null,
        visitorId: actor.kind === 'visitor' ? actor.visitorId : null,
        contactName,
        contactEmail,
        contactPhone,
        pageUrl: this.sanitizePageUrl(dto.pageUrl),
        pageTitle: dto.pageTitle?.trim().slice(0, 512) || null,
        // Пустой OPEN иначе живёт вечно: purge если так и не напишут.
        retentionPurgesAt: new Date(Date.now() + this.retentionDays() * 86_400_000),
      },
    });

    return this.getConversationOut(created.id, { forCustomer: true });
  }

  async getMyConversation(actor: SupportActor): Promise<SupportConversationOut | null> {
    const open = await this.findOpenForActor(actor);
    if (open) return this.getConversationOutForActor(open.id, actor);
    // closed: return latest if any
    const latest = await this.prisma.chatConversation.findFirst({
      where:
        actor.kind === 'user'
          ? {
              kind: ChatConversationKind.SUPPORT,
              userId: actor.userId,
              AND: [this.retentionActiveWhere()],
            }
          : {
              kind: ChatConversationKind.SUPPORT,
              visitorId: actor.visitorId,
              AND: [this.retentionActiveWhere()],
            },
      orderBy: { updatedAt: 'desc' },
    });
    if (!latest) return null;
    return this.getConversationOutForActor(latest.id, actor);
  }

  private retentionActiveWhere(): Prisma.ChatConversationWhereInput {
    return {
      OR: [{ retentionPurgesAt: null }, { retentionPurgesAt: { gt: new Date() } }],
    };
  }

  async getConversationOut(
    id: string,
    opts?: { forCustomer?: boolean },
  ): Promise<SupportConversationOut> {
    const c = await this.prisma.chatConversation.findFirst({
      where: {
        id,
        kind: ChatConversationKind.SUPPORT,
        ...this.retentionActiveWhere(),
      },
      include: {
        assigneeStaff: { select: { staffDisplayName: true, email: true } },
        messages: {
          where: { deletedAt: null },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { body: true, authorRole: true, createdAt: true },
        },
      },
    });
    if (!c) throw new NotFoundException('Обращение не найдено');
    return this.mapConversationListItem(c, opts);
  }

  /** Как getConversationOut + hasUnreadStaffReply для владельца (без email assignee). */
  private async getConversationOutForActor(
    id: string,
    actor: SupportActor,
  ): Promise<SupportConversationOut> {
    const out = await this.getConversationOut(id, { forCustomer: true });
    const hasUnreadStaffReply = await this.computeHasUnreadStaffReply(id, actor);
    return { ...out, hasUnreadStaffReply };
  }

  private async computeHasUnreadStaffReply(
    conversationId: string,
    actor: SupportActor,
  ): Promise<boolean> {
    const last = await this.prisma.chatMessage.findFirst({
      where: { conversationId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      select: { authorRole: true, createdAt: true },
    });
    if (!last || last.authorRole !== ChatMessageAuthorRole.STAFF) return false;

    if (actor.kind === 'visitor') {
      const row = await this.prisma.chatConversation.findFirst({
        where: { id: conversationId },
        select: { visitorLastReadAt: true },
      });
      const readAt = row?.visitorLastReadAt;
      return !readAt || readAt.getTime() < last.createdAt.getTime();
    }

    const rs = await this.prisma.chatReadState.findUnique({
      where: {
        conversationId_userId: { conversationId, userId: actor.userId },
      },
      select: { lastReadAt: true },
    });
    return !rs || rs.lastReadAt.getTime() < last.createdAt.getTime();
  }

  async assertActorCanAccess(conversationId: string, actor: SupportActor): Promise<{
    id: string;
    status: ChatConversationStatus;
    userId: string | null;
    visitorId: string | null;
    contactName: string | null;
    retentionPurgesAt: Date | null;
  }> {
    const conv = await this.prisma.chatConversation.findFirst({
      where: { id: conversationId, kind: ChatConversationKind.SUPPORT },
      select: {
        id: true,
        status: true,
        userId: true,
        visitorId: true,
        contactName: true,
        retentionPurgesAt: true,
      },
    });
    if (!conv) throw new NotFoundException('Обращение не найдено');
    if (conv.retentionPurgesAt && conv.retentionPurgesAt <= new Date()) {
      throw new ForbiddenException('Срок хранения переписки истёк');
    }
    if (actor.kind === 'user') {
      if (this.isStaffRole(actor.role)) {
        await this.assertStaffCanAccess(actor.userId, actor.role);
        return conv;
      }
      if (conv.userId !== actor.userId) throw new ForbiddenException('Нет доступа');
      return conv;
    }
    if (conv.visitorId !== actor.visitorId) throw new ForbiddenException('Нет доступа');
    return conv;
  }

  async listMessages(
    conversationId: string,
    actor: SupportActor,
    opts?: { limit?: number; beforeMessageId?: string | null },
  ): Promise<{ conversationId: string; messages: SupportChatMessageOut[]; hasOlder: boolean }> {
    const conv = await this.assertActorCanAccess(conversationId, actor);
    const limit = this.normalizeMessagesPageLimit(opts?.limit);

    const includePayload = {
      attachments: true,
      author: { select: this.chatAuthorInclude() },
    } as const;

    let messageWhere: Prisma.ChatMessageWhereInput = { conversationId: conv.id };
    const beforeId = opts?.beforeMessageId?.trim();
    if (beforeId) {
      const anchor = await this.prisma.chatMessage.findFirst({
        where: { id: beforeId, conversationId: conv.id },
        select: { id: true, createdAt: true },
      });
      if (!anchor) throw new BadRequestException('Неизвестная граница истории сообщений');
      messageWhere = {
        conversationId: conv.id,
        OR: [
          { createdAt: { lt: anchor.createdAt } },
          { AND: [{ createdAt: anchor.createdAt }, { id: { lt: anchor.id } }] },
        ],
      };
    }

    const rowsDesc = await this.prisma.chatMessage.findMany({
      where: messageWhere,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      include: includePayload,
    });
    const hasOlder = rowsDesc.length > limit;
    const chronological = rowsDesc.slice(0, limit).reverse();
    return {
      conversationId: conv.id,
      messages: chronological.map((r) => this.mapMessage(r, conv.contactName)),
      hasOlder,
    };
  }

  async postMessage(
    conversationId: string,
    actor: SupportActor,
    dto: PostSupportChatMessageDto,
  ): Promise<SupportChatMessageOut> {
    const conv = await this.assertActorCanAccess(conversationId, actor);
    const isStaff =
      actor.kind === 'user' && this.isStaffRole(actor.role);
    if (isStaff && conv.status === ChatConversationStatus.CLOSED) {
      throw new ForbiddenException('Обращение закрыто — откройте снова');
    }
    if (!isStaff && conv.status === ChatConversationStatus.CLOSED) {
      // reopen on customer message
      await this.prisma.chatConversation.update({
        where: { id: conv.id },
        data: { status: ChatConversationStatus.OPEN, retentionPurgesAt: null },
      });
    } else if (conv.retentionPurgesAt) {
      // Активность в OPEN — снимаем provisional purge (ensure/empty orphan).
      await this.prisma.chatConversation.update({
        where: { id: conv.id },
        data: { retentionPurgesAt: null },
      });
    }

    const authorRole = isStaff ? ChatMessageAuthorRole.STAFF : ChatMessageAuthorRole.CUSTOMER;
    const body = dto.body?.trim() ?? '';
    const att = dto.attachments ?? [];
    if (!body && att.length === 0) throw new BadRequestException('Пустое сообщение');
    if (body.length > SUPPORT_CHAT_POST_BODY_MAX_CHARS) {
      throw new BadRequestException('Слишком длинное сообщение');
    }
    if (att.length > 0) this.assertAttachmentRefsPayloadLimits(att);
    this.validateAttachmentKeys(
      conversationId,
      att.map((a) => a.fileUrl),
    );

    const createdAt = new Date();
    const authorUserId = actor.kind === 'user' ? actor.userId : null;
    const authorVisitorId = actor.kind === 'visitor' ? actor.visitorId : null;
    const ownerUserId =
      authorRole === ChatMessageAuthorRole.CUSTOMER
        ? authorUserId
        : (await this.prisma.chatConversation.findUnique({
            where: { id: conversationId },
            select: { userId: true },
          }))?.userId ?? null;

    const row = await this.prisma.chatMessage.create({
      data: {
        conversationId,
        authorUserId,
        authorVisitorId,
        authorRole,
        body,
        createdAt,
        attachments: { create: att.map((a) => this.attachmentCreateData(a, ownerUserId, createdAt)) },
      },
      include: {
        attachments: true,
        author: { select: this.chatAuthorInclude() },
      },
    });

    const pageUrl = this.sanitizePageUrl(dto.pageUrl);
    const pageTitle = dto.pageTitle?.trim().slice(0, 512) || undefined;
    await this.prisma.chatConversation.update({
      where: { id: conversationId },
      data: {
        lastMessageAt: createdAt,
        ...(authorRole === ChatMessageAuthorRole.CUSTOMER
          ? { lastCustomerMessageAt: createdAt }
          : {}),
        ...(pageUrl ? { pageUrl } : {}),
        ...(pageTitle ? { pageTitle } : {}),
      },
    });

    const out = this.mapMessage(row, conv.contactName);
    this.gateway?.broadcastNewMessage(conversationId, out);
    this.gateway?.broadcastConversationUpdated({ conversationId });

    void this.notifyEmail(conversationId, authorRole, body).catch((e) =>
      this.logger.warn(`support-chat notify mail failed: ${e instanceof Error ? e.message : e}`),
    );

    return out;
  }

  async deleteMessage(
    conversationId: string,
    messageId: string,
    actor: SupportActor,
  ): Promise<void> {
    const conv = await this.assertActorCanAccess(conversationId, actor);
    const msg = await this.prisma.chatMessage.findFirst({
      where: { id: messageId, conversationId: conv.id, deletedAt: null },
      select: {
        id: true,
        authorUserId: true,
        authorVisitorId: true,
        authorRole: true,
        createdAt: true,
      },
    });
    if (!msg) throw new NotFoundException();

    if (Date.now() > msg.createdAt.getTime() + SUPPORT_CHAT_DELETE_WITHIN_MS) {
      throw new ForbiddenException('Удалить сообщение можно только в течение 24 часов после отправки');
    }

    const isStaff = actor.kind === 'user' && this.isStaffRole(actor.role);
    if (!isStaff) {
      if (msg.authorRole !== ChatMessageAuthorRole.CUSTOMER) {
        throw new ForbiddenException('Можно удалить только своё сообщение');
      }
      if (actor.kind === 'user') {
        if (msg.authorUserId !== actor.userId) {
          throw new ForbiddenException('Можно удалить только своё сообщение');
        }
      } else if (msg.authorVisitorId !== actor.visitorId) {
        throw new ForbiddenException('Можно удалить только своё сообщение');
      }
    }

    await this.prisma.chatMessage.update({
      where: { id: msg.id },
      data: { deletedAt: new Date(), body: '' },
    });
    this.gateway?.broadcastMessageDeleted(conversationId, { id: messageId });
  }

  async markRead(conversationId: string, actor: SupportActor): Promise<{ ok: true }> {
    const conv = await this.assertActorCanAccess(conversationId, actor);
    const now = new Date();
    if (actor.kind === 'visitor') {
      await this.prisma.chatConversation.update({
        where: { id: conv.id },
        data: { visitorLastReadAt: now },
      });
      return { ok: true };
    }
    await this.prisma.chatReadState.upsert({
      where: {
        conversationId_userId: { conversationId: conv.id, userId: actor.userId },
      },
      create: { conversationId: conv.id, userId: actor.userId, lastReadAt: now },
      update: { lastReadAt: now },
    });
    if (this.isStaffRole(actor.role)) {
      this.gateway?.broadcastConversationUpdated({ conversationId });
    }
    return { ok: true };
  }

  async upload(
    conversationId: string,
    actor: SupportActor,
    file: Express.Multer.File,
  ): Promise<{ url: string; filename: string; mimeType: string; kind: ChatAttachmentKind }> {
    await this.assertActorCanAccess(conversationId, actor);
    if (!file?.buffer?.length) throw new BadRequestException('Файл пуст');
    const safeName = decodeUploadOriginalName(file.originalname);
    this.storage.assertLibraryFile({
      size: file.size,
      mimetype: file.mimetype,
      originalname: safeName,
    });
    const ext = this.storage.libraryFileExtension(file.mimetype, safeName || 'file');
    const objectKey = `${supportChatObjectPrefix(conversationId)}${randomBytes(16).toString('hex')}${ext}`;
    const { url } = await this.storage.uploadMediaLibraryObject(
      file.buffer,
      file.mimetype,
      objectKey,
      safeName,
    );
    const kind: ChatAttachmentKind =
      file.mimetype.startsWith('image/') && file.mimetype !== 'image/tiff'
        ? ChatAttachmentKind.IMAGE
        : ChatAttachmentKind.FILE;
    return {
      url,
      filename: safeName.slice(0, 512),
      mimeType: file.mimetype,
      kind,
    };
  }

  async adminList(
    staffUserId: string,
    staffRole: string,
    opts: { status?: 'OPEN' | 'CLOSED' | 'ALL'; assignee?: 'mine' | 'unassigned' | 'all'; q?: string },
  ): Promise<{ items: SupportConversationOut[] }> {
    await this.assertStaffCanAccess(staffUserId, staffRole);
    const status = opts.status ?? 'OPEN';
    const assignee = opts.assignee ?? 'all';
    const q = opts.q?.trim();

    const where: Prisma.ChatConversationWhereInput = {
      kind: ChatConversationKind.SUPPORT,
      AND: [this.retentionActiveWhere()],
      ...(status === 'ALL' ? {} : { status: status as ChatConversationStatus }),
      ...(assignee === 'mine' ? { assigneeStaffUserId: staffUserId } : {}),
      ...(assignee === 'unassigned' ? { assigneeStaffUserId: null } : {}),
      ...(q
        ? {
            OR: [
              { contactName: { contains: q, mode: 'insensitive' } },
              { contactEmail: { contains: q, mode: 'insensitive' } },
              { contactPhone: { contains: q, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const rows = await this.prisma.chatConversation.findMany({
      where,
      orderBy: [{ status: 'asc' }, { lastMessageAt: 'desc' }, { createdAt: 'desc' }],
      take: 200,
      include: {
        assigneeStaff: { select: { staffDisplayName: true, email: true } },
        messages: {
          where: { deletedAt: null },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { body: true, authorRole: true },
        },
      },
    });

    return { items: rows.map((r) => this.mapConversationListItem(r)) };
  }

  /**
   * Бейдж секции: число OPEN с «нужен ответ» (timestamps), общее для staff.
   * Не ChatReadState и не per-operator unread.
   */
  async adminUnreadNeedsReplyCount(staffUserId: string, staffRole: string): Promise<{ total: number }> {
    await this.assertStaffCanAccess(staffUserId, staffRole);
    const open = await this.prisma.chatConversation.findMany({
      where: {
        kind: ChatConversationKind.SUPPORT,
        status: ChatConversationStatus.OPEN,
        lastCustomerMessageAt: { not: null },
        AND: [this.retentionActiveWhere()],
      },
      select: { lastCustomerMessageAt: true, lastMessageAt: true, status: true },
      take: 500,
    });
    const total = open.filter((c) => this.needsStaffReply(c)).length;
    return { total };
  }

  /** assign/setStatus: не трогаем диалоги после retentionPurgesAt (до cron purge). */
  private async assertStaffConversationActive(conversationId: string): Promise<{ id: string }> {
    const conv = await this.prisma.chatConversation.findFirst({
      where: {
        id: conversationId,
        kind: ChatConversationKind.SUPPORT,
        AND: [this.retentionActiveWhere()],
      },
      select: { id: true },
    });
    if (!conv) throw new NotFoundException('Обращение не найдено');
    return conv;
  }

  async assign(
    conversationId: string,
    staffUserId: string,
    staffRole: string,
    assigneeStaffUserId: string | null | undefined,
  ): Promise<SupportConversationOut> {
    await this.assertStaffCanAccess(staffUserId, staffRole);
    await this.assertStaffConversationActive(conversationId);

    let next: string | null = null;
    if (assigneeStaffUserId === undefined || assigneeStaffUserId === null || assigneeStaffUserId === '') {
      next = null;
    } else if (assigneeStaffUserId === 'me') {
      next = staffUserId;
    } else {
      const targetId = assigneeStaffUserId.trim();
      const target = await this.prisma.user.findUnique({
        where: { id: targetId },
        select: { id: true, role: true, isActive: true },
      });
      if (!target?.isActive) {
        throw new BadRequestException('Сотрудник не найден');
      }
      if (target.role !== UserRole.ADMIN && target.role !== UserRole.MODERATOR) {
        throw new BadRequestException('Назначить можно только сотрудника');
      }
      const canSupport = await this.staffAccess.canAccessSection(
        target.id,
        target.role,
        'support',
      );
      if (!canSupport) {
        throw new BadRequestException('У сотрудника нет доступа к разделу «Обращения»');
      }
      next = target.id;
    }

    await this.prisma.chatConversation.update({
      where: { id: conversationId },
      data: { assigneeStaffUserId: next },
    });
    this.gateway?.broadcastConversationUpdated({ conversationId });
    return this.getConversationOut(conversationId);
  }

  async setStatus(
    conversationId: string,
    staffUserId: string,
    staffRole: string,
    status: ChatConversationStatus,
  ): Promise<SupportConversationOut> {
    await this.assertStaffCanAccess(staffUserId, staffRole);
    await this.assertStaffConversationActive(conversationId);

    const retentionPurgesAt =
      status === ChatConversationStatus.CLOSED
        ? new Date(Date.now() + this.retentionDays() * 86_400_000)
        : null;

    await this.prisma.chatConversation.update({
      where: { id: conversationId },
      data: { status, retentionPurgesAt },
    });
    this.gateway?.broadcastConversationUpdated({ conversationId });
    return this.getConversationOut(conversationId);
  }

  /**
   * GDPR / ручной purge: удалить диалог SUPPORT вместе с вложениями в сторедже
   * (включая upload без message под object prefix).
   * Retention-cron делает то же по `retentionPurgesAt`.
   */
  async eraseConversation(
    conversationId: string,
    staffUserId: string,
    staffRole: string,
  ): Promise<{ ok: true }> {
    await this.assertStaffCanAccess(staffUserId, staffRole);
    const conv = await this.prisma.chatConversation.findFirst({
      where: { id: conversationId, kind: ChatConversationKind.SUPPORT },
      include: {
        messages: { include: { attachments: true } },
      },
    });
    if (!conv) throw new NotFoundException('Обращение не найдено');

    for (const m of conv.messages) {
      for (const a of m.attachments) {
        const key = this.storage.tryPublicUrlToKey(a.fileUrl);
        if (key) {
          await this.storage.removeObjectKey(key).catch(() => undefined);
        }
      }
    }
    const prefix = supportChatObjectPrefix(conversationId);
    const orphanKeys = await this.storage
      .listObjectKeysWithPrefix(prefix)
      .catch(() => [] as string[]);
    for (const key of orphanKeys) {
      await this.storage.removeObjectKey(key).catch(() => undefined);
    }
    await this.prisma.chatConversation.delete({ where: { id: conversationId } });
    this.gateway?.broadcastConversationUpdated({ conversationId });
    return { ok: true };
  }

  /**
   * При логине: открытый SUPPORT-диалог гостя привязать к userId.
   */
  async mergeVisitorToUser(visitorId: string, userId: string): Promise<{ merged: boolean }> {
    const vid = visitorId?.trim();
    if (!vid || !userId) return { merged: false };

    const guestOpen = await this.prisma.chatConversation.findFirst({
      where: {
        kind: ChatConversationKind.SUPPORT,
        status: ChatConversationStatus.OPEN,
        visitorId: vid,
      },
      orderBy: { updatedAt: 'desc' },
    });
    if (!guestOpen) return { merged: false };

    const userOpen = await this.prisma.chatConversation.findFirst({
      where: {
        kind: ChatConversationKind.SUPPORT,
        status: ChatConversationStatus.OPEN,
        userId,
      },
      orderBy: { updatedAt: 'desc' },
    });

    if (userOpen && userOpen.id !== guestOpen.id) {
      // Duplicate: user уже имеет OPEN — переносим историю гостя в userOpen, гостевой закрываем.
      await this.prisma.chatMessage.updateMany({
        where: { conversationId: guestOpen.id },
        data: { conversationId: userOpen.id },
      });
      await this.prisma.chatMessage.updateMany({
        where: {
          conversationId: userOpen.id,
          authorVisitorId: vid,
          authorUserId: null,
        },
        data: { authorUserId: userId },
      });

      const userPatch: Prisma.ChatConversationUpdateInput = {};
      if (
        guestOpen.lastMessageAt &&
        (!userOpen.lastMessageAt || guestOpen.lastMessageAt > userOpen.lastMessageAt)
      ) {
        userPatch.lastMessageAt = guestOpen.lastMessageAt;
      }
      if (
        guestOpen.lastCustomerMessageAt &&
        (!userOpen.lastCustomerMessageAt ||
          guestOpen.lastCustomerMessageAt > userOpen.lastCustomerMessageAt)
      ) {
        userPatch.lastCustomerMessageAt = guestOpen.lastCustomerMessageAt;
      }
      if (Object.keys(userPatch).length > 0) {
        await this.prisma.chatConversation.update({
          where: { id: userOpen.id },
          data: userPatch,
        });
      }

      await this.prisma.chatConversation.update({
        where: { id: guestOpen.id },
        data: {
          status: ChatConversationStatus.CLOSED,
          userId,
          visitorId: null,
          lastMessageAt: null,
          lastCustomerMessageAt: null,
          retentionPurgesAt: new Date(Date.now() + this.retentionDays() * 86_400_000),
        },
      });
      this.gateway?.broadcastConversationUpdated({ conversationId: userOpen.id });
      this.gateway?.broadcastConversationUpdated({ conversationId: guestOpen.id });
      return { merged: true };
    }

    await this.prisma.chatConversation.update({
      where: { id: guestOpen.id },
      data: { userId, visitorId: null },
    });
    await this.prisma.chatMessage.updateMany({
      where: { conversationId: guestOpen.id, authorVisitorId: vid, authorUserId: null },
      data: { authorUserId: userId },
    });
    this.gateway?.broadcastConversationUpdated({ conversationId: guestOpen.id });
    return { merged: true };
  }

  async verifyJoinRoom(actor: SupportActor, conversationId: string): Promise<void> {
    await this.assertActorCanAccess(conversationId, actor);
  }

  private frontBaseUrl(): string {
    return (
      this.config.get<string>('FRONTEND_PUBLIC_URL')?.replace(/\/+$/, '') ||
      this.config.get<string>('NEXT_PUBLIC_SITE_URL')?.replace(/\/+$/, '') ||
      'http://localhost:3000'
    );
  }

  /**
   * Клиент → staff (`staff_support_chat_message`);
   * staff → клиент на contactEmail / user.email (`support_chat_reply`).
   * Получатели staff: `SUPPORT_CHAT_STAFF_EMAIL` → `ORDER_CHAT_STAFF_EMAIL` →
   * email assignee (если есть) → ADMIN / MODERATOR с секцией `support`.
   */
  private emailNotifyCooldownMs(): number {
    const raw = this.config.get<string>('SUPPORT_CHAT_EMAIL_NOTIFY_COOLDOWN_MS');
    if (raw != null && raw !== '') {
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 0) return n;
    }
    return SUPPORT_CHAT_EMAIL_NOTIFY_COOLDOWN_MS;
  }

  /**
   * CUSTOMER→staff пишет `supportEmailStaffNotifiedAt`;
   * STAFF→client — `supportEmailCustomerNotifiedAt` (DB, multi-instance).
   */
  private emailNotifyAtField(
    authorRole: ChatMessageAuthorRole,
  ): 'supportEmailStaffNotifiedAt' | 'supportEmailCustomerNotifiedAt' {
    return authorRole === ChatMessageAuthorRole.CUSTOMER
      ? 'supportEmailStaffNotifiedAt'
      : 'supportEmailCustomerNotifiedAt';
  }

  /** Занимает слот в БД (антигонка / multi-instance). `false` — ещё в cooldown. */
  private async tryClaimEmailNotifySlot(
    conversationId: string,
    authorRole: ChatMessageAuthorRole,
  ): Promise<boolean> {
    const cooldown = this.emailNotifyCooldownMs();
    if (cooldown <= 0) return true;
    const field = this.emailNotifyAtField(authorRole);
    const cutoff = new Date(Date.now() - cooldown);
    const now = new Date();
    const updated = await this.prisma.chatConversation.updateMany({
      where: {
        id: conversationId,
        OR: [{ [field]: null }, { [field]: { lt: cutoff } }],
      },
      data: { [field]: now },
    });
    return updated.count > 0;
  }

  /** Освободить слот, если письмо так и не ушло (нет адресатов / SMTP fail). */
  private async releaseEmailNotifySlot(
    conversationId: string,
    authorRole: ChatMessageAuthorRole,
  ): Promise<void> {
    const field = this.emailNotifyAtField(authorRole);
    await this.prisma.chatConversation
      .update({
        where: { id: conversationId },
        data: { [field]: null },
      })
      .catch(() => undefined);
  }

  private async notifyEmail(
    conversationId: string,
    authorRole: ChatMessageAuthorRole,
    body: string,
  ): Promise<void> {
    if (!(await this.tryClaimEmailNotifySlot(conversationId, authorRole))) return;

    const conv = await this.prisma.chatConversation.findUnique({
      where: { id: conversationId },
      select: {
        id: true,
        contactName: true,
        contactEmail: true,
        userId: true,
        assigneeStaff: { select: { email: true } },
      },
    });
    if (!conv) {
      await this.releaseEmailNotifySlot(conversationId, authorRole);
      return;
    }
    const snippet = body.trim().slice(0, 280) || '[вложение]';
    const site = this.frontBaseUrl();
    const adminUrl = `${site}/admin/support?c=${encodeURIComponent(conversationId)}`;

    try {
      if (authorRole === ChatMessageAuthorRole.CUSTOMER) {
        const recipients = await this.resolveStaffNotifyEmails(
          conv.assigneeStaff?.email?.trim() || null,
        );
        if (!recipients.length) {
          await this.releaseEmailNotifySlot(conversationId, authorRole);
          this.logger.warn(
            'Support-chat: no staff email recipients (set SUPPORT_CHAT_STAFF_EMAIL / ORDER_CHAT_STAFF_EMAIL or staff with section support)',
          );
          return;
        }
        await this.mail.sendSupportChatNotifyStaff({
          recipients,
          conversationId,
          contactName: conv.contactName,
          snippet,
          adminUrl,
        });
        return;
      }

      let to = conv.contactEmail?.trim() || null;
      if (!to && conv.userId) {
        const u = await this.prisma.user.findUnique({
          where: { id: conv.userId },
          select: { email: true },
        });
        to = u?.email?.trim() || null;
      }
      if (!to) {
        await this.releaseEmailNotifySlot(conversationId, authorRole);
        return;
      }
      await this.mail.sendSupportChatNotifyCustomer({
        to,
        customerName: conv.contactName,
        snippet,
        /** `?support=open` — виджет на витрине открывает панель. */
        chatUrl: `${site}/?support=open`,
      });
    } catch (e) {
      // SMTP/send fail: освобождаем слот, иначе 5 мин тишины без письма
      await this.releaseEmailNotifySlot(conversationId, authorRole);
      throw e;
    }
  }

  private async resolveStaffNotifyEmails(assigneeEmail: string | null): Promise<string[]> {
    const envOverride =
      this.config.get<string>('SUPPORT_CHAT_STAFF_EMAIL') ||
      this.config.get<string>('ORDER_CHAT_STAFF_EMAIL');
    if (envOverride?.trim()) {
      const { emails } = await this.staffAccess.resolveSupportNotifyRecipients(envOverride);
      return emails;
    }
    if (assigneeEmail) return [assigneeEmail];
    const { emails } = await this.staffAccess.resolveSupportNotifyRecipients(null);
    return emails;
  }
}
