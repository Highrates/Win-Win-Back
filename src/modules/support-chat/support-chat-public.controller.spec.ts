import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SupportChatPublicController } from './support-chat-public.controller';

describe('SupportChatPublicController', () => {
  const chat = {
    getMyConversation: vi.fn(),
    ensureMyConversation: vi.fn(),
    mergeVisitorToUser: vi.fn(),
    listMessages: vi.fn(),
    postMessage: vi.fn(),
    deleteMessage: vi.fn(),
    markRead: vi.fn(),
    upload: vi.fn(),
  };
  const visitors = {
    normalizeVisitorId: vi.fn(),
    verifyToken: vi.fn(),
    mintToken: vi.fn(),
    newVisitorId: vi.fn(),
  };

  let ctrl: SupportChatPublicController;

  beforeEach(() => {
    vi.clearAllMocks();
    ctrl = new SupportChatPublicController(chat as never, visitors as never);
  });

  describe('visitorSession remint', () => {
    it('mints new visitor when body empty', async () => {
      visitors.normalizeVisitorId.mockReturnValue(null);
      visitors.newVisitorId.mockReturnValue('v_new');
      visitors.mintToken.mockResolvedValue({ token: 't', visitorId: 'v_new', exp: 1 });

      await expect(ctrl.visitorSession({}, undefined)).resolves.toEqual({
        token: 't',
        visitorId: 'v_new',
        exp: 1,
      });
      expect(visitors.mintToken).toHaveBeenCalledWith('v_new');
    });

    it('requires Authorization Bearer for remint', async () => {
      visitors.normalizeVisitorId.mockReturnValue('v_known');
      await expect(ctrl.visitorSession({ visitorId: 'v_known' }, undefined)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('rejects remint when JWT visitorId mismatches', async () => {
      visitors.normalizeVisitorId.mockReturnValue('v_known');
      visitors.verifyToken.mockReturnValue('v_other');
      await expect(
        ctrl.visitorSession({ visitorId: 'v_known' }, 'Bearer tok'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('remints when JWT matches visitorId', async () => {
      visitors.normalizeVisitorId.mockReturnValue('v_known');
      visitors.verifyToken.mockReturnValue('v_known');
      visitors.mintToken.mockResolvedValue({ token: 't2', visitorId: 'v_known', exp: 2 });
      await expect(
        ctrl.visitorSession({ visitorId: 'v_known' }, 'Bearer tok'),
      ).resolves.toMatchObject({ visitorId: 'v_known', token: 't2' });
      expect(visitors.verifyToken).toHaveBeenCalledWith('tok');
    });
  });

  describe('mergeVisitor', () => {
    it('requires user actor', async () => {
      await expect(
        ctrl.mergeVisitor(
          { kind: 'visitor', visitorId: 'v1' },
          { visitorToken: 'vt' },
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('verifies visitorToken and merges', async () => {
      visitors.verifyToken.mockReturnValue('v1');
      chat.mergeVisitorToUser.mockResolvedValue({ merged: true });
      await expect(
        ctrl.mergeVisitor(
          { kind: 'user', userId: 'u1', role: UserRole.USER },
          { visitorToken: 'vt' },
        ),
      ).resolves.toEqual({ merged: true });
      expect(chat.mergeVisitorToUser).toHaveBeenCalledWith('v1', 'u1');
    });
  });
});
