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
    prisma.pricingProfile.findUnique.mockResolvedValue({
      id: 'pp-exw',
      incoterm: 'EXW',
      market: 'RU',
    });
    await expect(
      svc.update('g1', { pricingProfileId: 'pp-exw' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.update('g1', { pricingProfileId: 'pp-exw' })).rejects.toThrow(
      /только DDP-профиль рынка Россия/,
    );
    expect(prisma.userGroup.update).not.toHaveBeenCalled();
  });

  it('update: отклоняет FCA-профиль', async () => {
    prisma.pricingProfile.findUnique.mockResolvedValue({
      id: 'pp-fca',
      incoterm: 'FCA',
      market: 'RU',
    });
    await expect(svc.update('g1', { pricingProfileId: 'pp-fca' })).rejects.toThrow(
      /только DDP-профиль рынка Россия/,
    );
  });

  it('update: отклоняет DDP вне РФ (валюта ≠ ₽)', async () => {
    prisma.pricingProfile.findUnique.mockResolvedValue({
      id: 'pp-uz',
      incoterm: 'DDP',
      market: 'UZ',
    });
    await expect(svc.update('g1', { pricingProfileId: 'pp-uz' })).rejects.toThrow(
      /только DDP-профиль рынка Россия/,
    );
    expect(prisma.userGroup.update).not.toHaveBeenCalled();
  });

  it('update: принимает DDP-профиль RU', async () => {
    prisma.pricingProfile.findUnique.mockResolvedValue({
      id: 'pp-ddp',
      incoterm: 'DDP',
      market: 'RU',
    });
    await svc.update('g1', { pricingProfileId: 'pp-ddp' });
    expect(prisma.userGroup.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'g1' },
        data: expect.objectContaining({ pricingProfileId: 'pp-ddp' }),
      }),
    );
  });
});
