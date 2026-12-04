import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { UsersService } from './users.service';

function makeSvc() {
  const prisma = {} as never;
  const media = {} as never;
  const mail = {} as never;
  const profileResolver = {} as never;
  const inviteClaim = { consumeInTx: vi.fn() } as never;
  return new UsersService(prisma, media, mail, profileResolver, inviteClaim);
}

describe('UsersService (referrals)', () => {
  it('winWinReferralLevelInTx: возвращает level=2, если inviter уже L1', async () => {
    const svc = makeSvc() as any;
    const tx = {
      referral: {
        findFirst: vi.fn().mockResolvedValue({ id: 'x' }),
      },
    };
    const level = await svc.winWinReferralLevelInTx(tx, 'inviter');
    expect(level).toBe(2);
  });

  it('assertNoWinWinReferralCycleInTx: запрещает цикл, если referredId — предок referrerId', async () => {
    const svc = makeSvc() as any;
    const tx = {
      referral: {
        findFirst: vi
          .fn()
          // cur = A -> parent = B
          .mockResolvedValueOnce({ referrerId: 'B' })
          // cur = B -> parent = C
          .mockResolvedValueOnce({ referrerId: 'C' })
          // cur = C -> parent = TARGET(referredId)
          .mockResolvedValueOnce({ referrerId: 'TARGET' }),
      },
    };
    await expect(svc.assertNoWinWinReferralCycleInTx(tx, 'A', 'TARGET')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('ensurePartnerApplicationReferralCodeIfEmptyInTx: upsert при отсутствии профиля', async () => {
    const svc = makeSvc() as any;
    const upsert = vi.fn().mockResolvedValue(undefined);
    const tx = {
      userProfile: {
        findUnique: vi.fn().mockResolvedValue(null),
        upsert,
      },
    };
    await svc.ensurePartnerApplicationReferralCodeIfEmptyInTx(tx, 'U1', 'REF9');
    expect(upsert).toHaveBeenCalledWith({
      where: { userId: 'U1' },
      create: { userId: 'U1', partnerApplicationReferralCode: 'REF9' },
      update: { partnerApplicationReferralCode: 'REF9' },
    });
  });

  it('tryAttachWinWinReferralInTx: игнорирует только P2002, но пробрасывает BadRequestException', async () => {
    const svc = makeSvc() as any;
    svc.findActivePartnerByPublicReferralCode = vi.fn().mockResolvedValue({ userId: 'INV', winWinReferralCode: 'REF' });

    const tx = {
      referral: {
        findFirst: vi.fn().mockResolvedValue(null),
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue(undefined),
      },
    };

    // 1) BadRequestException из проверки цикла не должна проглатываться
    svc.assertNoWinWinReferralCycleInTx = vi.fn().mockRejectedValue(new BadRequestException('cycle'));
    await expect(svc.tryAttachWinWinReferralInTx(tx, 'NEW', 'REF')).rejects.toBeInstanceOf(BadRequestException);

    // 2) P2002 → attached: false (conflict)
    svc.assertNoWinWinReferralCycleInTx = vi.fn().mockResolvedValue(undefined);
    tx.referral.create = vi.fn().mockRejectedValue({ code: 'P2002' });
    await expect(svc.tryAttachWinWinReferralInTx(tx, 'NEW', 'REF')).resolves.toEqual({
      attached: false,
      reason: 'conflict',
    });
  });
});

describe('UsersService (admin delete)', () => {
  it('deleteRetailUserForAdmin deactivates and anonymizes retail user', async () => {
    const userUpdate = vi.fn();
    const prisma = {
      user: {
        findFirst: vi.fn().mockResolvedValue({ id: 'u1', isActive: true }),
        update: userUpdate,
      },
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<void>) =>
        fn({
          userGroupMember: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
          userProfile: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
          designer: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
          user: { update: userUpdate },
        }),
      ),
    };
    const svc = new UsersService(prisma as never, {} as never, {} as never, {} as never, {} as never);

    await svc.deleteRetailUserForAdmin('admin1', 'u1');

    expect(userUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'u1' },
        data: expect.objectContaining({ isActive: false, email: null, phone: null }),
      }),
    );
  });

  it('deleteRetailUserForAdmin rejects already deleted user', async () => {
    const prisma = {
      user: {
        findFirst: vi.fn().mockResolvedValue({ id: 'u1', isActive: false }),
      },
    };
    const svc = new UsersService(prisma as never, {} as never, {} as never, {} as never, {} as never);

    await expect(svc.deleteRetailUserForAdmin('admin1', 'u1')).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('UsersService.setDesignerSiteVisibility', () => {
  function visibilitySvc(prisma: unknown) {
    const svc = new UsersService(prisma as never, {} as never, {} as never, {} as never, {} as never);
    vi.spyOn(svc, 'getUserProfileVitrine').mockResolvedValue({ designerSiteVisible: true } as never);
    return svc;
  }

  it('отказывает не-партнёру', async () => {
    const update = vi.fn();
    const svc = visibilitySvc({
      userProfile: { findUnique: vi.fn().mockResolvedValue({ winWinPartnerApproved: false }) },
      designer: { update },
    });
    await expect(svc.setDesignerSiteVisibility('U1', true)).rejects.toBeInstanceOf(ForbiddenException);
    expect(update).not.toHaveBeenCalled();
  });

  it('создаёт запись дизайнера при первой публикации и пишет isPublic', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'd1' });
    const update = vi.fn().mockResolvedValue({ id: 'd1' });
    const findDesigner = vi.fn().mockResolvedValue(null);
    const svc = visibilitySvc({
      userProfile: { findUnique: vi.fn().mockResolvedValue({ winWinPartnerApproved: true }) },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          email: 'ann@example.com',
          profile: { firstName: 'Ann', lastName: 'Lee', avatarUrl: null },
        }),
      },
      designer: {
        findUnique: findDesigner,
        aggregate: vi.fn().mockResolvedValue({ _max: { sortOrder: 3 } }),
        create,
        update,
      },
    });

    await svc.setDesignerSiteVisibility('U1', true);

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].data).toEqual(
      expect.objectContaining({ userId: 'U1', isPublic: false, sortOrder: 4 }),
    );
    expect(update).toHaveBeenCalledWith({
      where: { userId: 'U1' },
      data: { isPublic: true, siteHiddenByAdmin: false },
    });
  });

  it('повторная публикация не создаёт вторую запись и снова пишет isPublic', async () => {
    const create = vi.fn();
    const update = vi.fn().mockResolvedValue({ id: 'd1' });
    const svc = visibilitySvc({
      userProfile: { findUnique: vi.fn().mockResolvedValue({ winWinPartnerApproved: true }) },
      designer: {
        findUnique: vi.fn().mockResolvedValue({ id: 'd1', userId: 'U1' }),
        create,
        update,
      },
    });

    await svc.setDesignerSiteVisibility('U1', true);
    await svc.setDesignerSiteVisibility('U1', false, { byAdmin: true });

    expect(create).not.toHaveBeenCalled();
    expect(update).toHaveBeenNthCalledWith(1, {
      where: { userId: 'U1' },
      data: { isPublic: true, siteHiddenByAdmin: false },
    });
    expect(update).toHaveBeenNthCalledWith(2, {
      where: { userId: 'U1' },
      data: { isPublic: false, siteHiddenByAdmin: true },
    });
  });
});

