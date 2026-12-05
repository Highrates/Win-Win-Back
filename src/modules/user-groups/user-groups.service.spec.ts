import { BadRequestException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UserGroupsService } from './user-groups.service';

describe('UserGroupsService pricingProfileId', () => {
  let prisma: {
    pricingProfile: { findUnique: ReturnType<typeof vi.fn> };
    referralProgramProfile: { findUnique: ReturnType<typeof vi.fn> };
    designerBonusProfile: { findUnique: ReturnType<typeof vi.fn> };
    userGroup: {
      findUnique: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
    };
  };
  let svc: UserGroupsService;

  beforeEach(() => {
    prisma = {
      pricingProfile: { findUnique: vi.fn() },
      referralProgramProfile: { findUnique: vi.fn().mockResolvedValue({ id: 'ref-1' }) },
      designerBonusProfile: { findUnique: vi.fn().mockResolvedValue({ id: 'bonus-1' }) },
      userGroup: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'g1',
          referralProgramProfileId: 'ref-1',
          designerBonusProfileId: 'bonus-1',
        }),
        update: vi.fn().mockResolvedValue({ id: 'g1' }),
      },
    };
    svc = new UserGroupsService(prisma as never);
    vi.spyOn(svc, 'getOne').mockResolvedValue({
      id: 'g1',
      name: 'VIP',
      label: 'VIP',
      slug: null,
      sortOrder: 0,
      referralProgramProfileId: 'ref-1',
      designerBonusProfileId: 'bonus-1',
      pricingProfileId: null,
      memberCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      referralProgramProfileName: 'Реф',
      designerBonusProfileName: 'Бонус',
      pricingProfileName: null,
    });
  });

  it('update: отклоняет EXW-профиль', async () => {
    prisma.pricingProfile.findUnique.mockResolvedValue({ id: 'pp-exw', incoterm: 'EXW' });
    await expect(
      svc.update('g1', { pricingProfileId: 'pp-exw' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.update('g1', { pricingProfileId: 'pp-exw' })).rejects.toThrow(
      'К группе можно привязать только DDP-профиль',
    );
    expect(prisma.userGroup.update).not.toHaveBeenCalled();
  });

  it('update: отклоняет FCA-профиль', async () => {
    prisma.pricingProfile.findUnique.mockResolvedValue({ id: 'pp-fca', incoterm: 'FCA' });
    await expect(svc.update('g1', { pricingProfileId: 'pp-fca' })).rejects.toThrow(
      'К группе можно привязать только DDP-профиль',
    );
  });

  it('update: принимает DDP-профиль', async () => {
    prisma.pricingProfile.findUnique.mockResolvedValue({ id: 'pp-ddp', incoterm: 'DDP' });
    await svc.update('g1', { pricingProfileId: 'pp-ddp' });
    expect(prisma.userGroup.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'g1' },
        data: expect.objectContaining({ pricingProfileId: 'pp-ddp' }),
      }),
    );
  });
});
