import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  ChatConversationKind,
  ChatConversationStatus,
  ChatMessageAuthorRole,
  UserRole,
} from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SupportChatService } from './support-chat.service';

describe('SupportChatService', () => {
  const prisma = {
    chatConversation: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
      findMany: vi.fn(),
    },
    chatMessage: {
      updateMany: vi.fn(),
      findFirst: vi.fn(),
    },
    user: { findUnique: vi.fn() },
  };
  const storage = {
    tryPublicUrlToKey: vi.fn((url: string) => {
      const m = url.match(/\/uploads\/(.+)$/);
      return m ? decodeURIComponent(m[1]) : null;
    }),
    removeObjectKey: vi.fn(),
    listObjectKeysWithPrefix: vi.fn().mockResolvedValue([]),
  };
  const mail = {
    sendSupportChatNotifyStaff: vi.fn(),
    sendSupportChatNotifyCustomer: vi.fn(),
  };
  const config = { get: vi.fn() };
  const staffAccess = {
    assertStaffCanAccessSection: vi.fn().mockResolvedValue(undefined),
    canAccessSection: vi.fn().mockResolvedValue(true),
    resolveSupportNotifyRecipients: vi.fn().mockResolvedValue({ emails: [], source: 'staff' }),
  };

  let svc: SupportChatService;

  beforeEach(() => {
    vi.clearAllMocks();
    config.get.mockImplementation((key: string) => {
      if (key === 'SUPPORT_CHAT_RETENTION_DAYS') return '90';
      if (key === 'SUPPORT_CHAT_EMAIL_NOTIFY_COOLDOWN_MS') return '0';
      return undefined;
    });
    svc = new SupportChatService(
      prisma as never,
      storage as never,
      mail as never,
      config as never,
      staffAccess as never,
    );
  });

  describe('assertActorCanAccess', () => {
    it('allows visitor owner', async () => {
      prisma.chatConversation.findFirst.mockResolvedValue({
        id: 'c1',
        status: ChatConversationStatus.OPEN,
        userId: null,
        visitorId: 'v1',
        contactName: 'Ann',
        retentionPurgesAt: null,
      });
      await expect(
        svc.assertActorCanAccess('c1', { kind: 'visitor', visitorId: 'v1' }),
      ).resolves.toMatchObject({ id: 'c1' });
    });

    it('denies foreign visitor', async () => {
      prisma.chatConversation.findFirst.mockResolvedValue({
        id: 'c1',
        status: ChatConversationStatus.OPEN,
        userId: null,
        visitorId: 'v1',
        contactName: null,
        retentionPurgesAt: null,
      });
      await expect(
        svc.assertActorCanAccess('c1', { kind: 'visitor', visitorId: 'v_other' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('denies expired retention', async () => {
      prisma.chatConversation.findFirst.mockResolvedValue({
        id: 'c1',
        status: ChatConversationStatus.CLOSED,
        userId: 'u1',
        visitorId: null,
        contactName: null,
        retentionPurgesAt: new Date(Date.now() - 1000),
      });
      await expect(
        svc.assertActorCanAccess('c1', {
          kind: 'user',
          userId: 'u1',
          role: UserRole.USER,
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('404 when missing', async () => {
      prisma.chatConversation.findFirst.mockResolvedValue(null);
      await expect(
        svc.assertActorCanAccess('c1', { kind: 'visitor', visitorId: 'v1' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('mergeVisitorToUser', () => {
    it('returns merged:false without open guest dialog', async () => {
      prisma.chatConversation.findFirst.mockResolvedValue(null);
      await expect(svc.mergeVisitorToUser('v1', 'u1')).resolves.toEqual({ merged: false });
    });

    it('attaches guest open dialog to user when user has none', async () => {
      prisma.chatConversation.findFirst
        .mockResolvedValueOnce({
          id: 'guest-c',
          updatedAt: new Date(),
        })
        .mockResolvedValueOnce(null);
      prisma.chatConversation.update.mockResolvedValue({});
      prisma.chatMessage.updateMany.mockResolvedValue({ count: 2 });

      await expect(svc.mergeVisitorToUser('v1', 'u1')).resolves.toEqual({ merged: true });

      expect(prisma.chatConversation.update).toHaveBeenCalledWith({
        where: { id: 'guest-c' },
        data: { userId: 'u1', visitorId: null },
      });
      expect(prisma.chatMessage.updateMany).toHaveBeenCalledWith({
        where: {
          conversationId: 'guest-c',
          authorVisitorId: 'v1',
          authorUserId: null,
        },
        data: { authorUserId: 'u1' },
      });
    });

    it('reparents guest history into userOpen then closes guest', async () => {
      const guestLast = new Date('2026-06-02T12:00:00.000Z');
      const guestCust = new Date('2026-06-02T11:00:00.000Z');
      prisma.chatConversation.findFirst
        .mockResolvedValueOnce({
          id: 'guest-c',
          updatedAt: new Date(),
          lastMessageAt: guestLast,
          lastCustomerMessageAt: guestCust,
        })
        .mockResolvedValueOnce({
          id: 'user-c',
          updatedAt: new Date(),
          lastMessageAt: new Date('2026-06-01T00:00:00.000Z'),
          lastCustomerMessageAt: null,
        });
      prisma.chatConversation.update.mockResolvedValue({});
      prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 });

      await expect(svc.mergeVisitorToUser('v1', 'u1')).resolves.toEqual({ merged: true });

      expect(prisma.chatMessage.updateMany).toHaveBeenNthCalledWith(1, {
        where: { conversationId: 'guest-c' },
        data: { conversationId: 'user-c' },
      });
      expect(prisma.chatMessage.updateMany).toHaveBeenNthCalledWith(2, {
        where: {
          conversationId: 'user-c',
          authorVisitorId: 'v1',
          authorUserId: null,
        },
        data: { authorUserId: 'u1' },
      });
      expect(prisma.chatConversation.update).toHaveBeenCalledWith({
        where: { id: 'user-c' },
        data: {
          lastMessageAt: guestLast,
          lastCustomerMessageAt: guestCust,
        },
      });
      expect(prisma.chatConversation.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'guest-c' },
          data: expect.objectContaining({
            status: ChatConversationStatus.CLOSED,
            userId: 'u1',
            visitorId: null,
            lastMessageAt: null,
            lastCustomerMessageAt: null,
            retentionPurgesAt: expect.any(Date),
          }),
        }),
      );
    });
  });

  describe('assign / setStatus retention', () => {
    it('rejects assign on expired (not found via retentionWhere)', async () => {
      prisma.chatConversation.findFirst.mockResolvedValue(null);
      await expect(
        svc.assign('c1', 'staff1', UserRole.ADMIN, 'me'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.chatConversation.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            AND: [
              expect.objectContaining({
                OR: [
                  { retentionPurgesAt: null },
                  { retentionPurgesAt: { gt: expect.any(Date) } },
                ],
              }),
            ],
          }),
        }),
      );
    });

    it('rejects setStatus on expired', async () => {
      prisma.chatConversation.findFirst.mockResolvedValue(null);
      await expect(
        svc.setStatus('c1', 'staff1', UserRole.ADMIN, ChatConversationStatus.CLOSED),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('rejects non-staff target', async () => {
      prisma.chatConversation.findFirst.mockResolvedValue({ id: 'c1' });
      prisma.user.findUnique.mockResolvedValue({
        id: 'u2',
        role: UserRole.USER,
        isActive: true,
      });
      await expect(
        svc.assign('c1', 'staff1', UserRole.ADMIN, 'u2'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects staff without support section', async () => {
      prisma.chatConversation.findFirst.mockResolvedValue({ id: 'c1' });
      prisma.user.findUnique.mockResolvedValue({
        id: 'm2',
        role: UserRole.MODERATOR,
        isActive: true,
      });
      staffAccess.canAccessSection.mockResolvedValue(false);
      await expect(
        svc.assign('c1', 'staff1', UserRole.ADMIN, 'm2'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('validateAttachmentKeys', () => {
    it('rejects keys that only startWith prefix before normalize (.. traversal)', () => {
      const cid = 'c1';
      const prefix = `objects/chat/support/${cid}/`;
      const evil = `${prefix}../../../objects/chat/support/OTHER/secret.pdf`;
      expect(evil.startsWith(prefix)).toBe(true);
      expect(() =>
        (svc as unknown as { validateAttachmentKeys: (id: string, urls: string[]) => void })
          .validateAttachmentKeys(cid, [`https://cdn.test/uploads/${evil}`]),
      ).toThrow(/Недопустимый URL/);
    });

    it('accepts key under conversation prefix', () => {
      expect(() =>
        (svc as unknown as { validateAttachmentKeys: (id: string, urls: string[]) => void })
          .validateAttachmentKeys('c1', [
            'https://cdn.test/uploads/objects/chat/support/c1/ab/file.pdf',
          ]),
      ).not.toThrow();
    });
  });

  describe('adminList retention', () => {
    it('filters expired conversations', async () => {
      prisma.chatConversation.findMany.mockResolvedValue([]);
      await svc.adminList('s1', UserRole.ADMIN, { status: 'OPEN' });
      expect(prisma.chatConversation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            kind: ChatConversationKind.SUPPORT,
            AND: [
              expect.objectContaining({
                OR: [
                  { retentionPurgesAt: null },
                  { retentionPurgesAt: { gt: expect.any(Date) } },
                ],
              }),
            ],
          }),
        }),
      );
    });
  });

  describe('assigneeLabel forCustomer', () => {
    const row = {
      id: 'c1',
      status: ChatConversationStatus.OPEN,
      contactName: 'Ann',
      contactEmail: 'a@b.c',
      contactPhone: null,
      userId: null,
      visitorId: 'v1',
      assigneeStaffUserId: 's1',
      pageUrl: null,
      pageTitle: null,
      lastMessageAt: null,
      lastCustomerMessageAt: null,
      createdAt: new Date('2026-01-01'),
      assigneeStaff: { staffDisplayName: null, email: 'staff@wupapa.test' },
      messages: [],
    };

    it('hides assignee email from customer-facing out', () => {
      const map = (
        svc as unknown as {
          mapConversationListItem: (
            c: typeof row,
            opts?: { forCustomer?: boolean },
          ) => { assigneeLabel: string | null };
        }
      ).mapConversationListItem.bind(svc);
      expect(map(row).assigneeLabel).toBe('staff@wupapa.test');
      expect(map(row, { forCustomer: true }).assigneeLabel).toBeNull();
    });

    it('prefers displayName over email for admin and customer', () => {
      const map = (
        svc as unknown as {
          mapConversationListItem: (
            c: typeof row,
            opts?: { forCustomer?: boolean },
          ) => { assigneeLabel: string | null };
        }
      ).mapConversationListItem.bind(svc);
      const named = {
        ...row,
        assigneeStaff: { staffDisplayName: 'Ира', email: 'staff@wupapa.test' },
      };
      expect(map(named).assigneeLabel).toBe('Ира');
      expect(map(named, { forCustomer: true }).assigneeLabel).toBe('Ира');
    });
  });

  describe('notifyEmail cooldown release on SMTP fail', () => {
    type Notify = (
      conversationId: string,
      authorRole: ChatMessageAuthorRole,
      body: string,
    ) => Promise<void>;

    it('releases claimed DB slot when send throws so next notify can retry', async () => {
      config.get.mockImplementation((key: string) => {
        if (key === 'SUPPORT_CHAT_EMAIL_NOTIFY_COOLDOWN_MS') return '300000';
        if (key === 'FRONTEND_PUBLIC_URL') return 'https://wupapa.test';
        return undefined;
      });
      prisma.chatConversation.updateMany.mockResolvedValue({ count: 1 });
      prisma.chatConversation.update.mockResolvedValue({});
      prisma.chatConversation.findUnique.mockResolvedValue({
        id: 'c1',
        contactName: 'Ann',
        contactEmail: 'ann@ex.test',
        userId: null,
        assigneeStaff: null,
      });
      mail.sendSupportChatNotifyCustomer.mockRejectedValueOnce(new Error('SMTP down'));

      const notify = (svc as unknown as { notifyEmail: Notify }).notifyEmail.bind(svc);

      await expect(
        notify('c1', ChatMessageAuthorRole.STAFF, 'hello'),
      ).rejects.toThrow(/SMTP down/);

      expect(prisma.chatConversation.update).toHaveBeenCalledWith({
        where: { id: 'c1' },
        data: { supportEmailCustomerNotifiedAt: null },
      });
    });
  });
});
