import { Injectable, NotFoundException } from '@nestjs/common';
import { ChatConversationKind, OrderStatus, Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { StaffAccessService } from '../staff/staff-access.service';
import { ObjectStorageService } from '../storage/object-storage.service';
import { orderDocumentFilename } from '../orders/order-document-labels';
import { openStoredFile, type StoredFileResponse } from '../storage/stored-file';

/** Пользователь (JWT) и/или visitor SUPPORT-сессия. */
export type PrivateFileViewer = {
  userId?: string;
  role?: string;
  visitorId?: string;
};

type FileRef = { url: string; filename: string; mimeType: string | null };

/**
 * Персональные файлы по составному id:
 * `chat:<attachmentId>`, `sourcing:<attachmentId|itemImageId>`, `order-doc:<documentId>`.
 * Покупатель — свои ORDER/SOURCING/SUPPORT; гость — только свой SUPPORT (`visitorId`);
 * staff `orders` — ORDER/SOURCING; staff `support` — SUPPORT (не пересекаются).
 * Чужой или несуществующий id — 404 без различия, чтобы не раскрывать наличие.
 */
@Injectable()
export class PrivateFilesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: ObjectStorageService,
    private readonly staffAccess: StaffAccessService,
  ) {}

  async open(viewer: PrivateFileViewer, fileRef: string): Promise<StoredFileResponse> {
    const ref = await this.find(viewer, fileRef);
    if (!ref) throw new NotFoundException('Файл не найден');
    return openStoredFile(this.storage, ref);
  }

  private isStaffRole(role: string | undefined): boolean {
    return role === UserRole.ADMIN || role === UserRole.MODERATOR;
  }

  private async find(viewer: PrivateFileViewer, fileRef: string): Promise<FileRef | null> {
    const sep = fileRef.indexOf(':');
    if (sep <= 0) return null;
    const type = fileRef.slice(0, sep);
    const id = fileRef.slice(sep + 1);
    if (!id) return null;

    if (type === 'chat') {
      const conversation = await this.chatConversationAccess(viewer);
      if (!conversation) return null;
      const a = await this.prisma.chatAttachment.findFirst({
        where: { id, message: { deletedAt: null, conversation } },
        select: { fileUrl: true, filename: true, mimeType: true },
      });
      return a ? { url: a.fileUrl, filename: a.filename, mimeType: a.mimeType } : null;
    }

    // sourcing / order-doc — только user JWT (не visitor)
    if (!viewer.userId) return null;
    const userId = viewer.userId;
    const staffOrders =
      this.isStaffRole(viewer.role) &&
      (await this.staffAccess.canAccessOrdersSection(userId, viewer.role as UserRole));

    if (type === 'sourcing') {
      const a = await this.prisma.sourcingRequestAttachment.findFirst({
        where: { id, ...(staffOrders ? {} : { request: { userId } }) },
        select: { url: true, filename: true, mimeType: true },
      });
      if (a) return { url: a.url, filename: a.filename, mimeType: a.mimeType };

      const img = await this.prisma.sourcingRequestItemImage.findFirst({
        where: { id, ...(staffOrders ? {} : { item: { request: { userId } } }) },
        select: { url: true, filename: true, mimeType: true },
      });
      return img ? { url: img.url, filename: img.filename, mimeType: img.mimeType } : null;
    }

    if (type === 'order-doc') {
      const d = await this.prisma.orderDocument.findFirst({
        where: {
          id,
          ...(staffOrders ? {} : { order: { userId, status: { not: OrderStatus.DRAFT } } }),
        },
        select: { kind: true, url: true },
      });
      return d ? { url: d.url, filename: orderDocumentFilename(d.kind, d.url), mimeType: null } : null;
    }

    return null;
  }

  private async chatConversationAccess(
    viewer: PrivateFileViewer,
  ): Promise<Prisma.ChatConversationWhereInput | null> {
    const retention: Prisma.ChatConversationWhereInput = {
      OR: [{ retentionPurgesAt: null }, { retentionPurgesAt: { gt: new Date() } }],
    };

    const or: Prisma.ChatConversationWhereInput[] = [];

    if (viewer.visitorId) {
      or.push({ kind: ChatConversationKind.SUPPORT, visitorId: viewer.visitorId });
    }

    if (viewer.userId) {
      const userId = viewer.userId;
      or.push({
        kind: ChatConversationKind.ORDER,
        order: { userId, status: { not: OrderStatus.DRAFT } },
      });
      or.push({ kind: ChatConversationKind.SOURCING, sourcingRequest: { userId } });
      or.push({ kind: ChatConversationKind.SUPPORT, userId });

      if (this.isStaffRole(viewer.role)) {
        const role = viewer.role as UserRole;
        const [canOrders, canSupport] = await Promise.all([
          this.staffAccess.canAccessOrdersSection(userId, role),
          this.staffAccess.canAccessSection(userId, role, 'support'),
        ]);
        if (canOrders) {
          or.push({ kind: ChatConversationKind.ORDER });
          or.push({ kind: ChatConversationKind.SOURCING });
        }
        if (canSupport) {
          or.push({ kind: ChatConversationKind.SUPPORT });
        }
      }
    }

    if (!or.length) return null;
    return { AND: [retention, { OR: or }] };
  }
}
