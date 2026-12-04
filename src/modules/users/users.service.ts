import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { Prisma, UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { randomBytes } from 'node:crypto';
import { slugifyVariantLabel } from '../catalog/slug-transliteration';
import { sanitizeProfileAboutHtml } from '../blog/blog-html.util';
import { MediaLibraryService } from '../media-library/media-library.service';
import { MailService } from '../auth/mail.service';
import {
  mapUserProfileToVitrineDto,
  USER_PROFILE_VITRINE_SELECT,
  type UserProfileVitrineDto,
} from './dto/user-profile-vitrine.dto';
import { normalizeEmailOrPhoneForLookup } from '../../common/utils/phone-normalize';
import {
  createdAtInRange,
  parseDashboardDateRange,
} from '../../common/utils/dashboard-date-range';
import { UserGroupProfileResolverService } from '../user-group-profiles/user-group-profile-resolver.service';
import { assertPasswordPolicy } from '../auth/password-policy';
import { InviteClaimService } from '../auth/invite-claim.service';

/** Символы для публичного кода (без 0/O, I, L). */
const WinWinCrockford = '0123456789ABCDEFGHJKMNPQRSTVWXYZ' as const;

/** URL в img / video / source внутри aboutHtml (S3, не data:). */
function extractMediaSrcUrlsFromAboutHtml(html: string | null | undefined): string[] {
  if (!html?.trim()) return [];
  const out = new Set<string>();
  for (const re of [
    /<img\b[^>]*?\bsrc=["']([^"']+)["']/gi,
    /<video\b[^>]*?\bsrc=["']([^"']+)["']/gi,
    /<source\b[^>]*?\bsrc=["']([^"']+)["']/gi,
  ]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
      const u = m[1]?.trim();
      if (u && (u.startsWith('http://') || u.startsWith('https://')) && !u.startsWith('data:')) {
        out.add(u);
      }
    }
  }
  return [...out];
}

@Injectable()
export class UsersService {
  constructor(
    private prisma: PrismaService,
    private media: MediaLibraryService,
    private mail: MailService,
    private profileResolver: UserGroupProfileResolverService,
    private inviteClaim: InviteClaimService,
  ) {}

  async existsByPhoneOrEmail(phoneDigits: string | null, emailLower: string | null): Promise<boolean> {
    const or: Prisma.UserWhereInput[] = [];
    if (phoneDigits) or.push({ phone: phoneDigits });
    if (emailLower) {
      const e = emailLower.trim().toLowerCase();
      if (e) or.push({ email: e });
    }
    if (!or.length) return false;
    const u = await this.prisma.user.findFirst({
      where: { OR: or, isActive: true },
      select: { id: true },
    });
    return !!u;
  }

  /** Другой активный пользователь (не `excludeUserId`) уже владеет этим телефоном или email. */
  async isPhoneOrEmailTakenByOther(
    phoneDigits: string | null,
    emailLower: string | null,
    excludeUserId: string,
  ): Promise<boolean> {
    const or: Prisma.UserWhereInput[] = [];
    if (phoneDigits) or.push({ phone: phoneDigits });
    if (emailLower) {
      const e = emailLower.trim().toLowerCase();
      if (e) or.push({ email: e });
    }
    if (!or.length) return false;
    const u = await this.prisma.user.findFirst({
      where: { id: { not: excludeUserId }, isActive: true, OR: or },
      select: { id: true },
    });
    return !!u;
  }

  async changePassword(userId: string, currentPassword: string, newPassword: string) {
    assertPasswordPolicy(newPassword);
    const ok = await this.checkPassword(userId, currentPassword);
    if (!ok) {
      throw new UnauthorizedException('Неверный текущий пароль');
    }
    const passwordHash = await bcrypt.hash(newPassword, 10);
    await this.prisma.user.update({
      where: { id: userId },
      data: { passwordHash },
    });
    return { ok: true as const };
  }

  /** Сброс пароля по ссылке из письма (без текущего пароля). */
  async setPasswordWithoutCurrent(userId: string, newPassword: string) {
    assertPasswordPolicy(newPassword);
    const user = await this.prisma.user.findFirst({
      where: { id: userId, isActive: true },
      select: { id: true, passwordHash: true },
    });
    if (!user?.passwordHash) {
      throw new BadRequestException('Ссылка недействительна или истекла');
    }
    const passwordHash = await bcrypt.hash(newPassword, 10);
    await this.prisma.user.update({
      where: { id: userId },
      data: { passwordHash },
    });
    return { ok: true as const };
  }

  async updateAccountConsents(
    userId: string,
    body: { consentPersonalData: boolean; consentSmsMarketing: boolean },
  ) {
    const now = new Date();
    const row = await this.prisma.user.update({
      where: { id: userId },
      data: {
        consentPersonalDataAcceptedAt: body.consentPersonalData ? now : null,
        consentSmsMarketingAcceptedAt: body.consentSmsMarketing ? now : null,
      },
      select: {
        id: true,
        email: true,
        phone: true,
        consentPersonalDataAcceptedAt: true,
        consentSmsMarketingAcceptedAt: true,
      },
    });
    return row;
  }

  /**
   * Привязка по публичному ref-коду (регистрация или accept invite). Идемпотентно, если upline уже есть.
   */
  private async winWinReferralLevelInTx(
    tx: Prisma.TransactionClient,
    inviterUserId: string,
  ): Promise<1 | 2> {
    const inviterIsL1UnderRoot = await tx.referral.findFirst({
      where: { referredId: inviterUserId, level: 1 },
      select: { id: true },
    });
    return inviterIsL1UnderRoot ? 2 : 1;
  }

  /**
   * Запрет циклов в дереве рефералов.
   *
   * Проверяем, что `referredId` не является предком `referrerId`:
   * referrerId -> ... -> referredId (по цепочке "кто пригласил X").
   *
   * В модели Wupapa глубина обычно 2, но для защиты от неконсистентных данных
   * ставим ограничение на шаги.
   */
  private async assertNoWinWinReferralCycleInTx(
    tx: Prisma.TransactionClient,
    referrerId: string,
    referredId: string,
  ): Promise<void> {
    if (!referrerId || !referredId) return;
    if (referrerId === referredId) {
      throw new BadRequestException('Нельзя привязать пользователя к самому себе');
    }
    let cur = referrerId;
    for (let k = 0; k < 12; k++) {
      const rel = await tx.referral.findFirst({
        where: { referredId: cur },
        select: { referrerId: true },
      });
      if (!rel?.referrerId) return;
      if (rel.referrerId === referredId) {
        throw new BadRequestException('Нельзя создать цикл в реферальной структуре');
      }
      if (rel.referrerId === cur) {
        // на всякий случай от "битого" ребра A->A в БД
        throw new BadRequestException('Неконсистентная реферальная структура');
      }
      cur = rel.referrerId;
    }
  }

  async tryAttachWinWinReferralInTx(
    tx: Prisma.TransactionClient,
    newUserId: string,
    refRaw: string,
  ): Promise<
    | { attached: true; sponsorRefCode: string }
    | { attached: false; reason: 'invalid_code' | 'self' | 'already_has_sponsor' | 'conflict' }
  > {
    const t = (refRaw ?? '').trim();
    if (t.length < 3) return { attached: false, reason: 'invalid_code' };
    const inv = await this.findActivePartnerByPublicReferralCode(t);
    if (!inv) return { attached: false, reason: 'invalid_code' };
    if (inv.userId === newUserId) return { attached: false, reason: 'self' };
    const level = await this.winWinReferralLevelInTx(tx, inv.userId);
    const clash = await tx.referral.findUnique({ where: { referredId: newUserId } });
    if (clash) return { attached: false, reason: 'already_has_sponsor' };
    try {
      await this.assertNoWinWinReferralCycleInTx(tx, inv.userId, newUserId);
      await tx.referral.create({
        data: { referrerId: inv.userId, referredId: newUserId, level },
      });
      return { attached: true, sponsorRefCode: inv.winWinReferralCode };
    } catch (e) {
      // Игнорируем только конфликт уникальности `Referral.referredId` (гонка).
      const code = typeof e === 'object' && e && 'code' in e ? (e as { code?: unknown }).code : undefined;
      if (code === 'P2002') return { attached: false, reason: 'conflict' };
      throw e;
    }
  }

  /** Существующий USER: проставить реф-дерево по коду, если ещё нет записи Referred. */
  async tryAttachWinWinReferralByCodeForExistingUser(
    userId: string,
    refRaw: string,
  ): Promise<
    | { attached: true; sponsorRefCode: string }
    | { attached: false; reason: 'invalid_code' | 'self' | 'already_has_sponsor' | 'conflict' }
  > {
    return this.prisma.$transaction((tx) => this.tryAttachWinWinReferralInTx(tx, userId, refRaw));
  }

  /** Закрепить код спонсора в заявке (только если поле ещё пустое) — становится read-only в UI. */
  async ensurePartnerApplicationReferralCodeIfEmpty(userId: string, refCode: string): Promise<void> {
    await this.ensurePartnerApplicationReferralCodeIfEmptyInTx(this.prisma, userId, refCode);
  }

  async ensurePartnerApplicationReferralCodeIfEmptyInTx(
    tx: Prisma.TransactionClient | PrismaService,
    userId: string,
    refCode: string,
  ): Promise<void> {
    const code = (refCode ?? '').trim();
    if (code.length < 3) return;
    const profile = await tx.userProfile.findUnique({
      where: { userId },
      select: { partnerApplicationReferralCode: true },
    });
    if (profile?.partnerApplicationReferralCode?.trim()) return;
    await tx.userProfile.upsert({
      where: { userId },
      create: { userId, partnerApplicationReferralCode: code },
      update: { partnerApplicationReferralCode: code },
    });
  }

  async createRetailUser(dto: {
    phone: string | null;
    email: string | null;
    password: string;
    consentPersonalData: boolean;
    consentSms: boolean;
    /** Публичный реф. номер партнёра Wupapa: L1, если владелец — не L1; иначе L2. */
    referralCode?: string | null;
    /** После `DesignerInvite` — погасить приглашение. */
    designerInviteId?: string | null;
  }) {
    if (!dto.phone && !dto.email) {
      throw new BadRequestException('Нужен телефон или email');
    }
    const email = dto.email ? dto.email.trim().toLowerCase() : null;
    const phone = dto.phone;
    const or: Prisma.UserWhereInput[] = [];
    if (phone) or.push({ phone });
    if (email) or.push({ email });
    const existing = await this.prisma.user.findFirst({
      where: { OR: or },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException('Пользователь с таким телефоном или email уже зарегистрирован');
    }

    assertPasswordPolicy(dto.password);
    const passwordHash = await bcrypt.hash(dto.password, 10);
    const now = new Date();
    const refRaw = (dto.referralCode ?? '').trim();
    const designerInviteId = (dto.designerInviteId ?? '').trim() || null;

    /** Код спонсора для заявки «Стать партнёром» (invite / ?ref= при регистрации). */
    let sponsorRefForProfile: string | null = null;
    if (refRaw.length >= 3) {
      const inv = await this.findActivePartnerByPublicReferralCode(refRaw);
      if (inv) sponsorRefForProfile = inv.winWinReferralCode;
    }

    return this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email,
          phone,
          passwordHash,
          role: UserRole.USER,
          consentPersonalDataAcceptedAt: dto.consentPersonalData ? now : null,
          consentSmsMarketingAcceptedAt: dto.consentSms ? now : null,
          profile: {
            create: sponsorRefForProfile
              ? { partnerApplicationReferralCode: sponsorRefForProfile }
              : {},
          },
        },
      });

      let referralWarning: string | undefined;
      const refAttempted = refRaw.length >= 3;
      if (refAttempted) {
        const attach = await this.tryAttachWinWinReferralInTx(tx, user.id, refRaw);
        if (!attach.attached) {
          referralWarning =
            'Реферальный номер не найден или недействителен. Аккаунт создан без привязки к партнёру.';
        }
      }

      if (designerInviteId && email) {
        await this.inviteClaim.consumeInTx(tx, designerInviteId, email);
      }

      const { passwordHash: _pw, ...safe } = user;
      return { user: safe, referralWarning };
    });
  }

  async listRetailUsers(params: {
    skip: number;
    take: number;
    q?: string;
    from?: string;
    to?: string;
  }) {
    const q = params.q?.trim();
    const digits = q?.replace(/\D/g, '') ?? '';
    const createdAt = createdAtInRange(parseDashboardDateRange(params.from, params.to));
    const where: Prisma.UserWhereInput = {
      role: UserRole.USER,
      isActive: true,
      ...(createdAt ? { createdAt } : {}),
      ...(q
        ? {
            OR: [
              { email: { contains: q, mode: 'insensitive' } },
              ...(digits.length >= 3 ? [{ phone: { contains: digits } }] : []),
            ],
          }
        : {}),
    };

    const designerWhere: Prisma.UserWhereInput = {
      ...where,
      profile: { is: { winWinPartnerApproved: true } },
    };

    const [items, total, designerTotal] = await Promise.all([
      this.prisma.user.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: params.skip,
        take: params.take,
        select: {
          id: true,
          email: true,
          phone: true,
          isActive: true,
          createdAt: true,
          consentPersonalDataAcceptedAt: true,
          consentSmsMarketingAcceptedAt: true,
          profile: { select: { firstName: true, lastName: true, winWinPartnerApproved: true } },
        },
      }),
      this.prisma.user.count({ where }),
      this.prisma.user.count({ where: designerWhere }),
    ]);

    return { items, total, designerTotal };
  }

  async findByEmailOrPhone(emailOrPhone: string) {
    const lookup = normalizeEmailOrPhoneForLookup(emailOrPhone);
    if (!lookup) return null;

    if (lookup.kind === 'email') {
      return this.prisma.user.findFirst({
        where: { email: lookup.value, isActive: true },
        include: { profile: true },
      });
    }

    return this.prisma.user.findFirst({
      where: { phone: lookup.value, isActive: true },
      include: { profile: true },
    });
  }

  async findById(id: string) {
    return this.prisma.user.findUnique({
      where: { id, isActive: true },
      include: { profile: true },
    });
  }

  /** Без passwordHash — для API /users/me, /auth/me */
  async findByIdPublic(id: string) {
    const user = await this.findById(id);
    if (!user) return null;
    const { passwordHash: _, ...safe } = user;
    return safe;
  }

  async checkPassword(userId: string, password: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { passwordHash: true },
    });
    if (!user?.passwordHash) return false;
    return bcrypt.compare(password, user.passwordHash);
  }

  async create(dto: { email?: string; phone?: string; password: string }) {
    assertPasswordPolicy(dto.password);
    const passwordHash = await bcrypt.hash(dto.password, 10);
    return this.prisma.user.create({
      data: {
        email: dto.email,
        phone: dto.phone,
        passwordHash,
        role: UserRole.USER,
        profile: { create: {} },
      },
    });
  }

  async getUserProfileVitrine(userId: string): Promise<UserProfileVitrineDto> {
    const p = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: USER_PROFILE_VITRINE_SELECT,
    });
    if (!p) {
      throw new NotFoundException('Профиль не найден');
    }
    const u = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true },
    });
    const email = u?.email?.trim() ? u.email.trim() : null;

    let designerSlug: string | null = null;
    let designerSiteVisible = false;
    let designerSiteHiddenByAdmin = false;
    let designerLikesUserCount: number | null = null;
    let designerCasesCount: number | null = null;
    if (p.winWinPartnerApproved) {
      const [designer, casesCount] = await Promise.all([
        this.prisma.designer.findUnique({
          where: { userId },
          select: { slug: true, isPublic: true, likesUserCount: true, siteHiddenByAdmin: true },
        }),
        this.prisma.case.count({ where: { userId } }),
      ]);
      designerSlug = designer?.slug ?? null;
      designerSiteVisible = designer?.isPublic ?? false;
      designerSiteHiddenByAdmin = designer?.siteHiddenByAdmin === true && !designer.isPublic;
      designerLikesUserCount = typeof designer?.likesUserCount === 'number' ? designer.likesUserCount : null;
      designerCasesCount = typeof casesCount === 'number' ? casesCount : null;
    }

    const [userGroupLabel, designerBonus] = await Promise.all([
      this.profileResolver.getUserGroupLabel(userId),
      this.profileResolver.resolveDesignerBonusForUser(userId),
    ]);

    return mapUserProfileToVitrineDto(
      p,
      email,
      this.isReferralInviteCodeExempt(email),
      designerSlug,
      designerSiteVisible,
      designerSiteHiddenByAdmin,
      designerLikesUserCount,
      designerCasesCount,
      userGroupLabel,
      designerBonus.designerOwnCatalogBonusPercent,
    );
  }

  /**
   * Видимость страницы дизайнера на сайте (только одобренные партнёры).
   * `byAdmin`: скрытие помечает `siteHiddenByAdmin`, публикация сбрасывает флаг.
   * Самостоятельное изменение дизайнером флаг тоже сбрасывает.
   */
  async setDesignerSiteVisibility(
    userId: string,
    visible: boolean,
    opts?: { byAdmin?: boolean },
  ) {
    const p = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: { winWinPartnerApproved: true },
    });
    if (!p?.winWinPartnerApproved) {
      throw new ForbiddenException('Доступно только партнёрам Wupapa');
    }
    await this.ensureDesignerRecordForWinWinPartner(userId);
    const siteHiddenByAdmin = Boolean(opts?.byAdmin) && !visible;
    await this.prisma.designer.update({
      where: { userId },
      data: { isPublic: visible, siteHiddenByAdmin },
    });
    return this.getUserProfileVitrine(userId);
  }

  /** Создаёт запись каталога для одобренного партнёра (slug, имя, фото). Идемпотентно. При гонке за slug — повтор с суффиксом (уникальный индекс в БД). */
  private async ensureDesignerRecordForWinWinPartner(userId: string): Promise<void> {
    const row = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: { winWinPartnerApproved: true },
    });
    if (!row?.winWinPartnerApproved) return;

    const existing = await this.prisma.designer.findUnique({ where: { userId } });
    if (existing) return;

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, profile: { select: { firstName: true, lastName: true, avatarUrl: true } } },
    });
    const displayName = this.buildDesignerDisplayName(user?.profile ?? null, user?.email ?? null);
    const emailLocal = (user?.email ?? '').trim().split('@')[0] ?? '';
    const base =
      slugifyVariantLabel(displayName || emailLocal || 'designer').slice(0, 72) ||
      slugifyVariantLabel('designer').slice(0, 72) ||
      'designer';

    const maxOrder = await this.prisma.designer.aggregate({ _max: { sortOrder: true } });
    const sortOrder = (maxOrder._max.sortOrder ?? 0) + 1;

    const photoUrl = user?.profile?.avatarUrl?.trim() || null;

    for (let i = 0; i < 64; i++) {
      const slug = i === 0 ? base : `${base}-${i + 1}`;
      try {
        await this.prisma.designer.create({
          data: {
            userId,
            slug,
            displayName,
            photoUrl,
            isPublic: false,
            sortOrder,
          },
        });
        return;
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
          const t = e.meta?.target;
          const target = Array.isArray(t) ? t : typeof t === 'string' ? [t] : [];
          if (target.includes('userId')) {
            return;
          }
          continue;
        }
        throw e;
      }
    }
    throw new BadRequestException('Не удалось сгенерировать адрес страницы дизайнера');
  }

  private buildDesignerDisplayName(
    profile: { firstName: string | null; lastName: string | null } | null | undefined,
    email: string | null | undefined,
  ): string {
    const parts = [profile?.firstName, profile?.lastName]
      .filter((x) => x && String(x).trim())
      .map((x) => String(x).trim());
    if (parts.length) return parts.join(' ');
    const local = email?.trim() ? email.trim().split('@')[0] : '';
    if (local) return local;
    return 'Дизайнер';
  }

  private async syncDesignerCardFromProfile(
    userId: string,
    profile: { firstName: string | null; lastName: string | null; avatarUrl: string | null },
  ): Promise<void> {
    const approved = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: { winWinPartnerApproved: true },
    });
    if (!approved?.winWinPartnerApproved) return;

    const d = await this.prisma.designer.findUnique({ where: { userId }, select: { id: true } });
    if (!d) {
      await this.ensureDesignerRecordForWinWinPartner(userId);
      return;
    }
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true },
    });
    const displayName = this.buildDesignerDisplayName(profile, user?.email ?? null);
    await this.prisma.designer.update({
      where: { userId },
      data: {
        displayName,
        photoUrl: profile.avatarUrl?.trim() || null,
      },
    });
  }

  /** Список email (через запятую в `WINWIN_REFERRAL_EXEMPT_EMAILS`) без обязательного реф. кода (первые на платформе). */
  private isReferralInviteCodeExempt(email: string | null | undefined): boolean {
    const raw = process.env.WINWIN_REFERRAL_EXEMPT_EMAILS ?? '';
    if (!raw.trim() || !email?.trim()) return false;
    const set = new Set(
      raw
        .split(',')
        .map((e) => e.trim().toLowerCase())
        .filter((e) => e.length > 0),
    );
    return set.has(email.trim().toLowerCase());
  }

  /** Нормализация введённого кода (как в БД: без пробелов/дефисов, upper). */
  private normalizeWinWinPublicReferralCodeInput(raw: string): string {
    return raw.replace(/[\s-]/g, '').toUpperCase();
  }

  /**
   * Партнёр по публичному реф. коду (только одобренные).
   * Нужно для кликабельного реф. кода в админке.
   */
  async findActivePartnerByWinWinPublicReferralCodeForAdmin(
    raw: string,
  ): Promise<{ userId: string; winWinReferralCode: string } | null> {
    return this.findActivePartnerByPublicReferralCode(raw);
  }

  /**
   * Профиль одобренного партнёра с таким публичным реф. кодом.
   * `raw` — ввод пользователя; сравнение с `UserProfile.winWinReferralCode`.
   */
  private async findActivePartnerByPublicReferralCode(
    raw: string,
  ): Promise<{ userId: string; winWinReferralCode: string } | null> {
    const n = this.normalizeWinWinPublicReferralCodeInput(raw);
    if (n.length < 3) return null;
    const p = await this.prisma.userProfile.findFirst({
      where: { winWinPartnerApproved: true, winWinReferralCode: n },
      select: { userId: true, winWinReferralCode: true },
    });
    if (!p?.winWinReferralCode) return null;
    return { userId: p.userId, winWinReferralCode: p.winWinReferralCode };
  }

  private randomWinWinReferralCodeBytes(length: number): string {
    const buf = randomBytes(length);
    let s = '';
    for (let i = 0; i < length; i++) s += WinWinCrockford[buf[i]! % 32]!;
    return s;
  }

  /** Публичный реф. код для партнёра (у одобренных; уникален). */
  async ensureWinWinReferralCodeForUser(userId: string): Promise<string> {
    const row = await this.prisma.userProfile.findUnique({ where: { userId } });
    if (row?.winWinReferralCode) return row.winWinReferralCode;
    for (let k = 0; k < 32; k++) {
      const candidate = this.randomWinWinReferralCodeBytes(8);
      try {
        const u = await this.prisma.userProfile.update({
          where: { userId },
          data: { winWinReferralCode: candidate },
        });
        return u.winWinReferralCode!;
      } catch {
        /* unique collision */
      }
    }
    throw new BadRequestException('Не удалось сгенерировать реферальный номер');
  }

  async listPartnerApplicationsForAdmin(params: {
    skip: number;
    take: number;
    from?: string;
    to?: string;
  }) {
    const take = Math.min(100, Math.max(1, params.take));
    const skip = Math.max(0, params.skip);
    const submittedAt = createdAtInRange(parseDashboardDateRange(params.from, params.to));
    const where = {
      role: UserRole.USER,
      isActive: true,
      profile: {
        is: {
          partnerApplicationSubmittedAt: submittedAt
            ? { gte: submittedAt.gte, lt: submittedAt.lt }
            : { not: null },
          winWinPartnerApproved: false,
          partnerApplicationRejectedAt: null,
        },
      },
    } as const;
    const [items, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        orderBy: { profile: { partnerApplicationSubmittedAt: 'desc' } },
        skip,
        take,
        include: {
          profile: {
            select: {
              firstName: true,
              lastName: true,
              city: true,
              partnerApplicationSubmittedAt: true,
              partnerApplicationReferralCode: true,
              partnerApplicationCvUrl: true,
            },
          },
        },
      }),
      this.prisma.user.count({ where }),
    ]);
    return { items, total };
  }

  /** Сколько заявок на партнёра в очереди (для бейджа в админ-меню). */
  async countPendingPartnerApplicationsForAdmin(): Promise<{ total: number }> {
    const where = {
      role: UserRole.USER,
      isActive: true,
      profile: {
        is: {
          partnerApplicationSubmittedAt: { not: null },
          winWinPartnerApproved: false,
          partnerApplicationRejectedAt: null,
        },
      },
    } as const;
    const total = await this.prisma.user.count({ where });
    return { total };
  }

  /** Дашборд: новые регистрации USER за период (или 0 без from/to). */
  async getDashboardSignupSummaryForAdmin(opts?: {
    from?: string;
    to?: string;
  }): Promise<{ new: number }> {
    const createdAt = createdAtInRange(parseDashboardDateRange(opts?.from, opts?.to));
    if (!createdAt) return { new: 0 };
    const total = await this.prisma.user.count({
      where: { role: UserRole.USER, isActive: true, createdAt },
    });
    return { new: total };
  }

  /**
   * Дашборд: новые партнёры за период (момент одобрения).
   * Очередь заявок — отдельно (`partner-applications` / pending-count), не KPI «Новые».
   */
  async getDashboardPartnersSummaryForAdmin(opts?: {
    from?: string;
    to?: string;
  }): Promise<{ new: number }> {
    const approvedAt = createdAtInRange(parseDashboardDateRange(opts?.from, opts?.to));
    if (!approvedAt) return { new: 0 };
    const total = await this.prisma.user.count({
      where: {
        role: UserRole.USER,
        isActive: true,
        profile: {
          is: {
            winWinPartnerApproved: true,
            winWinPartnerApprovedAt: { gte: approvedAt.gte, lt: approvedAt.lt },
          },
        },
      },
    });
    return { new: total };
  }

  /**
   * Одобрение заявки: партнёр, реф. код, запись в Referral (L1/L2 рассчитывается так же, как в `tryAttachWinWinReferralInTx`),
   * если в заявке был валидный чужой ref-код и пользователь ещё не привязан.
   */
  async approveWinWinPartnerByAdmin(targetUserId: string) {
    const result = await this.prisma.$transaction(async (tx) => {
      const p = await tx.userProfile.findUnique({ where: { userId: targetUserId } });
      if (!p?.partnerApplicationSubmittedAt) {
        throw new BadRequestException('Нет заявки на рассмотрении');
      }
      if (p.winWinPartnerApproved) {
        throw new BadRequestException('Пользователь уже дизайнер-партнёр Wupapa');
      }
      if (p.partnerApplicationRejectedAt) {
        throw new BadRequestException('Заявка отклонена, ожидается повторная подача');
      }

      let publicCode = p.winWinReferralCode;
      if (!publicCode) {
        for (let k = 0; k < 32; k++) {
          const candidate = this.randomWinWinReferralCodeBytes(8);
          const clash = await tx.userProfile.findFirst({ where: { winWinReferralCode: candidate } });
          if (!clash) {
            publicCode = candidate;
            break;
          }
        }
        if (!publicCode) {
          throw new BadRequestException('Не удалось сгенерировать реферальный номер');
        }
      }

      await tx.userProfile.update({
        where: { userId: targetUserId },
        data: {
          winWinPartnerApproved: true,
          winWinPartnerApprovedAt: new Date(),
          winWinReferralCode: publicCode,
          partnerApplicationRejectedAt: null,
        },
      });

      const u = await tx.user.findUnique({
        where: { id: targetUserId },
        select: {
          email: true,
          profile: { select: { firstName: true, lastName: true } },
        },
      });

      if (p.partnerApplicationReferralCode?.trim()) {
        const n = this.normalizeWinWinPublicReferralCodeInput(p.partnerApplicationReferralCode);
        const inv = await tx.userProfile.findFirst({
          where: { winWinPartnerApproved: true, winWinReferralCode: n },
        });
        if (inv && inv.userId !== targetUserId) {
          const ex = await tx.referral.findUnique({ where: { referredId: targetUserId } });
          if (!ex) {
            const level = await this.winWinReferralLevelInTx(tx, inv.userId);
            await this.assertNoWinWinReferralCycleInTx(tx, inv.userId, targetUserId);
            await tx.referral.create({
              data: { referrerId: inv.userId, referredId: targetUserId, level },
            });
          }
        }
      }

      const email = u?.email?.trim() ? u.email.trim().toLowerCase() : null;
      const name =
        [u?.profile?.firstName, u?.profile?.lastName]
          .filter((x) => x && String(x).trim().length > 0)
          .map((x) => String(x).trim())
          .join(' ') || null;
      return { ok: true as const, winWinReferralCode: publicCode!, email, name };
    });

    await this.ensureDesignerRecordForWinWinPartner(targetUserId);

    // Письмо о смене статуса — best-effort (не блокируем апрув).
    if (result.email) {
      this.mail
        .sendWinWinPartnerApproved({
          to: result.email,
          name: result.name,
          referralCode: result.winWinReferralCode,
        })
        .catch(() => undefined);
    }
    const { email: _e, name: _n, ...publicResult } = result;
    return publicResult;
  }

  /** Отклонение заявки: данные в профиле сохраняются для просмотра, из очереди снимается. */
  async rejectWinWinPartnerByAdmin(targetUserId: string) {
    const p = await this.prisma.userProfile.findUnique({ where: { userId: targetUserId } });
    if (!p?.partnerApplicationSubmittedAt) {
      throw new BadRequestException('Нет заявки на рассмотрении');
    }
    if (p.winWinPartnerApproved) {
      throw new BadRequestException('Пользователь уже дизайнер-партнёр Wupapa');
    }
    if (p.partnerApplicationRejectedAt) {
      throw new BadRequestException('Заявка уже отклонена');
    }
    await this.prisma.userProfile.update({
      where: { userId: targetUserId },
      data: { partnerApplicationRejectedAt: new Date() },
    });
    return { ok: true as const };
  }

  /**
   * L1 (прямые) и L2 (привлечённые ими) для админки «Структура дизайнера».
   *
   * Важно: `Referral.level` в нашей модели — не “глубина относительно произвольного корня”,
   * а уровень относительно реферальной программы (L1/L2) и зависит от позиции приглашающего.
   * Поэтому для админской таблицы “структура конкретного пользователя” глубину считаем
   * исключительно по графу `referrerId -> referredId`, игнорируя сохранённый `level`.
   */
  async getWinWinReferralStructureForAdmin(partnerUserId: string) {
    const p = await this.prisma.userProfile.findUnique({
      where: { userId: partnerUserId },
      select: { winWinPartnerApproved: true },
    });
    if (!p?.winWinPartnerApproved) {
      return {
        l1: [] as {
          id: string;
          userId: string;
          email: string | null;
          name: string;
          isPartner: boolean;
          joinedAt: string;
          l2: { id: string; userId: string; email: string | null; name: string; isPartner: boolean; joinedAt: string }[];
        }[],
      };
    }
    const l1Rels = await this.prisma.referral.findMany({
      where: { referrerId: partnerUserId },
      orderBy: { createdAt: 'asc' },
      include: {
        referred: {
          select: {
            id: true,
            email: true,
            profile: {
              select: {
                firstName: true,
                lastName: true,
                city: true,
                avatarUrl: true,
                winWinPartnerApproved: true,
                partnerApplicationRejectedAt: true,
              },
            },
          },
        },
      },
    });
    const l1Ids = l1Rels.map((r) => r.referredId);
    const l2Rels =
      l1Ids.length > 0
        ? await this.prisma.referral.findMany({
            where: { referrerId: { in: l1Ids } },
            orderBy: { createdAt: 'asc' },
            include: {
              referred: {
                select: {
                  id: true,
                  email: true,
                  profile: {
                    select: {
                      firstName: true,
                      lastName: true,
                      city: true,
                      avatarUrl: true,
                      winWinPartnerApproved: true,
                      partnerApplicationRejectedAt: true,
                    },
                  },
                },
              },
            },
          })
        : [];
    const l2ByL1 = new Map<string, typeof l2Rels>();
    for (const r2 of l2Rels) {
      const list = l2ByL1.get(r2.referrerId) ?? [];
      list.push(r2);
      l2ByL1.set(r2.referrerId, list);
    }
    const mapRow = (r2: (typeof l2Rels)[0]) => {
      if (r2.referred.profile?.partnerApplicationRejectedAt) return null;
      const f2 = r2.referred.profile?.firstName?.trim() ?? '';
      const l2n = r2.referred.profile?.lastName?.trim() ?? '';
      const name2 = [f2, l2n].filter(Boolean).join(' ') || '—';
      const city2 = r2.referred.profile?.city?.trim() || null;
      const av2 = r2.referred.profile?.avatarUrl?.trim() || null;
      return {
        id: r2.id,
        userId: r2.referredId,
        email: r2.referred.email,
        name: name2,
        city: city2,
        avatarUrl: av2,
        isPartner: Boolean(r2.referred.profile?.winWinPartnerApproved),
        joinedAt: r2.createdAt.toISOString(),
      };
    };
    const l1 = l1Rels.flatMap((r) => {
      if (r.referred.profile?.partnerApplicationRejectedAt) return [];
      const f = r.referred.profile?.firstName?.trim() ?? '';
      const l = r.referred.profile?.lastName?.trim() ?? '';
      const name = [f, l].filter(Boolean).join(' ') || '—';
      const l2 = (l2ByL1.get(r.referredId) ?? []).map(mapRow).filter(Boolean) as {
        id: string;
        userId: string;
        email: string | null;
        name: string;
        city: string | null;
        avatarUrl: string | null;
        isPartner: boolean;
        joinedAt: string;
      }[];
      const city = r.referred.profile?.city?.trim() || null;
      const avatarUrl = r.referred.profile?.avatarUrl?.trim() || null;
      return {
        id: r.id,
        userId: r.referredId,
        email: r.referred.email,
        name,
        city,
        avatarUrl,
        isPartner: Boolean(r.referred.profile?.winWinPartnerApproved),
        joinedAt: r.createdAt.toISOString(),
        l2,
      };
    });
    return { l1 };
  }

  /** Команда и реф. структура для ЛК партнёра (витрина «Команда»). */
  async getWinWinPartnerTeamOverview(partnerUserId: string) {
    const approved = await this.prisma.userProfile.findUnique({
      where: { userId: partnerUserId },
      select: { winWinPartnerApproved: true, winWinReferralCode: true },
    });
    if (!approved?.winWinPartnerApproved) {
      throw new ForbiddenException('Раздел доступен одобренным партнёрам Wupapa');
    }
    const { l1 } = await this.getWinWinReferralStructureForAdmin(partnerUserId);
    const inviter = await this.getWinWinReferralInviterForAdmin(partnerUserId);
    let designerSlug: string | null = null;
    if (inviter) {
      const d = await this.prisma.designer.findUnique({
        where: { userId: inviter.referrerId },
        select: { slug: true },
      });
      designerSlug = d?.slug?.trim() ?? null;
    }
    const level1 = l1.length;
    const level2 = l1.reduce((acc, row) => acc + row.l2.length, 0);
    // ЛК: без email (PII). Админская структура — через getWinWinReferralStructureForAdmin.
    const l1Public = l1.map(({ email: _e, l2, ...row }) => ({
      ...row,
      l2: l2.map(({ email: _e2, ...m }) => m),
    }));
    /** Код сразу в ответе — модалка «По ссылке» не ждёт отдельный /profile. */
    const myReferralCode =
      approved.winWinReferralCode?.trim() ||
      (await this.ensureWinWinReferralCodeForUser(partnerUserId));
    return {
      inviter: inviter
        ? {
            userId: inviter.referrerId,
            name: inviter.name,
            designerSlug,
          }
        : null,
      myReferralCode,
      counts: { total: level1 + level2, level1, level2 },
      l1: l1Public,
    };
  }

  /** Пригласивший партнёр (кто «над» в структуре). */
  async getWinWinReferralInviterForAdmin(userId: string): Promise<{
    referrerId: string;
    email: string | null;
    name: string;
    winWinReferralCode: string | null;
    joinedAt: string;
  } | null> {
    const rel = await this.prisma.referral.findFirst({
      where: { referredId: userId },
      orderBy: { createdAt: 'asc' },
      include: {
        referrer: {
          select: {
            id: true,
            email: true,
            profile: { select: { firstName: true, lastName: true, winWinReferralCode: true } },
          },
        },
      },
    });
    if (!rel?.referrer) return null;
    const f = rel.referrer.profile?.firstName?.trim() ?? '';
    const l = rel.referrer.profile?.lastName?.trim() ?? '';
    const name = [f, l].filter(Boolean).join(' ') || '—';
    return {
      referrerId: rel.referrer.id,
      email: rel.referrer.email,
      name,
      winWinReferralCode: rel.referrer.profile?.winWinReferralCode ?? null,
      joinedAt: rel.createdAt.toISOString(),
    };
  }

  /** Заявка на статус партнёра Wupapa (текст + CV). */
  async submitPartnerApplication(
    userId: string,
    file: Express.Multer.File | undefined,
    coverLetter: string,
    referralCode: string | undefined,
  ) {
    const text = (coverLetter ?? '').trim();
    if (text.length < 20) {
      throw new BadRequestException('Расскажите о себе: не меньше 20 символов');
    }
    if (text.length > 50_000) {
      throw new BadRequestException('Слишком длинный текст');
    }
    const before = await this.prisma.userProfile.findUnique({ where: { userId } });
    if (before?.winWinPartnerApproved) {
      throw new BadRequestException('Вы уже дизайнер-партнёр Wupapa');
    }
    if (before?.partnerApplicationSubmittedAt && !before?.partnerApplicationRejectedAt) {
      throw new BadRequestException('Заявка уже подана');
    }

    const u = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true },
    });
    const email = u?.email?.trim() ? u.email.trim() : null;
    const exempt = this.isReferralInviteCodeExempt(email);
    const code =
      (referralCode ?? '').trim() || (before?.partnerApplicationReferralCode ?? '').trim();
    let storedRef: string | null = null;
    if (!exempt) {
      // Анти-перебор: одинаковая задержка и недифференцированная ошибка.
      const delayMs = 250;
      await new Promise((r) => setTimeout(r, delayMs));
      const invalid = code.length < 3 || code.length > 64;
      const inv = invalid ? null : await this.findActivePartnerByPublicReferralCode(code);
      if (invalid || !inv || inv.userId === userId) {
        throw new BadRequestException('Некорректные данные');
      }
      storedRef = inv.winWinReferralCode;
    }

    let publicUrl: string | null = null;
    if (file) {
      this.media.assertLkProfileRichFile(file);
      publicUrl = (await this.uploadToUserProfileFolder(userId, file)).publicUrl;
    }
    const now = new Date();

    await this.prisma.userProfile.upsert({
      where: { userId },
      create: {
        userId,
        partnerApplicationCoverLetter: text,
        partnerApplicationCvUrl: publicUrl,
        partnerApplicationSubmittedAt: now,
        partnerApplicationReferralCode: storedRef,
        partnerApplicationRejectedAt: null,
      },
      update: {
        partnerApplicationCoverLetter: text,
        partnerApplicationCvUrl: publicUrl,
        partnerApplicationSubmittedAt: now,
        partnerApplicationReferralCode: storedRef,
        partnerApplicationRejectedAt: null,
      },
    });
    return this.getUserProfileVitrine(userId);
  }

  private vitrineImageUrls(p: { avatarUrl: string | null; coverImageUrls: Prisma.JsonValue } | null): string[] {
    const out: string[] = [];
    const a = p?.avatarUrl?.trim();
    if (a) out.push(a);
    const raw = p?.coverImageUrls;
    if (Array.isArray(raw)) {
      for (const x of raw) {
        if (typeof x === 'string' && x.trim()) out.push(x.trim());
      }
    }
    return out;
  }

  private async deleteReplacedVitrineImageUrls(
    beforeUrls: string[],
    afterUrls: string[],
  ): Promise<void> {
    const afterSet = new Set(afterUrls);
    for (const u of beforeUrls) {
      if (!afterSet.has(u)) {
        try {
          await this.media.tryDeleteObjectByPublicUrlIfUnreferenced(u);
        } catch {
          /* best-effort */
        }
      }
    }
  }

  private vitrineAllReferencedImageUrls(
    p: { avatarUrl: string | null; coverImageUrls: Prisma.JsonValue; aboutHtml: string | null } | null,
  ): string[] {
    if (!p) return [];
    return [
      ...this.vitrineImageUrls(p),
      ...extractMediaSrcUrlsFromAboutHtml(p.aboutHtml),
    ];
  }

  async updateUserProfileVitrine(
    userId: string,
    patch: {
      firstName?: string;
      lastName?: string;
      city?: string;
      services?: string[] | null;
      aboutHtml?: string | null;
      coverLayout?: '4:3' | '16:9' | null;
      coverImageUrls?: string[] | null;
      avatarUrl?: string | null;
    },
  ) {
    const sanitizedAbout =
      patch.aboutHtml === undefined
        ? undefined
        : patch.aboutHtml == null || String(patch.aboutHtml).trim() === ''
          ? null
          : sanitizeProfileAboutHtml(patch.aboutHtml);
    const patchForDb =
      patch.aboutHtml === undefined ? patch : { ...patch, aboutHtml: sanitizedAbout };

    const beforeRow = await this.prisma.userProfile.findUnique({ where: { userId } });
    const beforeUrls = this.vitrineAllReferencedImageUrls(beforeRow);
    const result = await this.prisma.userProfile.upsert({
      where: { userId },
      create: {
        userId,
        firstName: patchForDb.firstName,
        lastName: patchForDb.lastName,
        city: patchForDb.city,
        services: patchForDb.services == null ? undefined : patchForDb.services,
        aboutHtml: patchForDb.aboutHtml,
        coverLayout: patchForDb.coverLayout,
        coverImageUrls: patchForDb.coverImageUrls == null ? undefined : patchForDb.coverImageUrls,
        avatarUrl: patchForDb.avatarUrl,
      },
      update: {
        ...(patchForDb.firstName !== undefined ? { firstName: patchForDb.firstName } : {}),
        ...(patchForDb.lastName !== undefined ? { lastName: patchForDb.lastName } : {}),
        ...(patchForDb.city !== undefined ? { city: patchForDb.city } : {}),
        ...(patchForDb.services !== undefined
          ? { services: patchForDb.services == null ? Prisma.JsonNull : patchForDb.services }
          : {}),
        ...(patchForDb.aboutHtml !== undefined ? { aboutHtml: patchForDb.aboutHtml } : {}),
        ...(patchForDb.coverLayout !== undefined ? { coverLayout: patchForDb.coverLayout } : {}),
        ...(patchForDb.coverImageUrls !== undefined
          ? { coverImageUrls: patchForDb.coverImageUrls == null ? Prisma.JsonNull : patchForDb.coverImageUrls }
          : {}),
        ...(patchForDb.avatarUrl !== undefined ? { avatarUrl: patchForDb.avatarUrl } : {}),
      },
    });
    const afterUrls = this.vitrineAllReferencedImageUrls(result);
    void this.deleteReplacedVitrineImageUrls(beforeUrls, afterUrls).catch(() => undefined);
    if (patch.firstName !== undefined || patch.lastName !== undefined) {
      void this.media
        .syncUserProfileMediaFolderName(userId, result.lastName, result.firstName)
        .catch(() => undefined);
    }
    await this.syncDesignerCardFromProfile(userId, {
      firstName: result.firstName,
      lastName: result.lastName,
      avatarUrl: result.avatarUrl,
    });
    return this.getUserProfileVitrine(userId);
  }

  async ackProfileOnboarding(userId: string) {
    await this.prisma.userProfile.upsert({
      where: { userId },
      create: { userId, profileOnboardingPending: false },
      update: { profileOnboardingPending: false },
    });
    return this.getUserProfileVitrine(userId);
  }

  private async uploadToUserProfileFolder(userId: string, file: Express.Multer.File) {
    if (!file) throw new BadRequestException('File is required');
    const prof = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: { firstName: true, lastName: true },
    });
    const folderId = await this.media.ensureUserProfileFolderId(userId, {
      firstName: prof?.firstName,
      lastName: prof?.lastName,
    });
    const row = await this.media.uploadObject(file, folderId);
    return { publicUrl: row.publicUrl, mediaObjectId: row.id };
  }

  async uploadUserAvatarImage(userId: string, file: Express.Multer.File) {
    this.media.assertLkVitrineImage(file, 'avatar');
    return this.uploadToUserProfileFolder(userId, file);
  }

  async uploadUserCoverImage(userId: string, file: Express.Multer.File) {
    this.media.assertLkVitrineImage(file, 'cover');
    return this.uploadToUserProfileFolder(userId, file);
  }

  async uploadUserProfileRichMedia(userId: string, file: Express.Multer.File) {
    this.media.assertLkProfileRichFile(file);
    return this.uploadToUserProfileFolder(userId, file);
  }

  async findRetailUserByIdForAdmin(id: string) {
    const adminUserInclude = {
      profile: true as const,
      designer: { select: { slug: true, isPublic: true, likesUserCount: true } },
    };
    let u = await this.prisma.user.findFirst({
      where: { id, role: UserRole.USER, isActive: true },
      include: adminUserInclude,
    });
    if (!u) throw new NotFoundException('User not found');
    if (u.profile?.winWinPartnerApproved && !u.profile.winWinReferralCode) {
      await this.ensureWinWinReferralCodeForUser(id);
      u = await this.prisma.user.findFirst({
        where: { id, role: UserRole.USER, isActive: true },
        include: adminUserInclude,
      });
      if (!u) throw new NotFoundException('User not found');
    }
    const { passwordHash: _, ...safe } = u;
    return {
      ...safe,
      referralInviteCodeExempt: this.isReferralInviteCodeExempt(safe.email),
    };
  }

  /** Мягкое удаление клиента: деактивация + анонимизация (заказы и история сохраняются). */
  async deleteRetailUserForAdmin(_actorUserId: string, id: string): Promise<void> {
    await this.anonymizeAndDeactivateRetailUser(id);
  }

  /** Самоудаление из ЛК — тот же soft-delete, что и у админа. */
  async deleteMyRetailAccount(userId: string): Promise<void> {
    await this.anonymizeAndDeactivateRetailUser(userId);
  }

  private async anonymizeAndDeactivateRetailUser(id: string): Promise<void> {
    const user = await this.prisma.user.findFirst({
      where: { id, role: UserRole.USER },
      select: { id: true, isActive: true },
    });
    if (!user) throw new NotFoundException('User not found');
    if (!user.isActive) throw new BadRequestException('Пользователь уже удалён');

    await this.prisma.$transaction(async (tx) => {
      await tx.userGroupMember.deleteMany({ where: { userId: id } });

      await tx.userProfile.updateMany({
        where: { userId: id },
        data: {
          firstName: null,
          lastName: null,
          avatarUrl: null,
          city: null,
          services: Prisma.DbNull,
          aboutHtml: null,
          coverLayout: null,
          coverImageUrls: Prisma.DbNull,
          winWinReferralCode: null,
          winWinPartnerApproved: false,
          partnerApplicationCoverLetter: null,
          partnerApplicationCvUrl: null,
          partnerApplicationSubmittedAt: null,
          partnerApplicationRejectedAt: null,
          partnerApplicationReferralCode: null,
          companyName: null,
          inn: null,
          kpp: null,
          legalAddress: null,
          bankName: null,
          bankAccount: null,
          kycData: Prisma.DbNull,
        },
      });

      await tx.designer.updateMany({
        where: { userId: id },
        data: { isPublic: false },
      });

      await tx.user.update({
        where: { id },
        data: {
          isActive: false,
          email: null,
          phone: null,
          passwordHash: null,
          consentPersonalDataAcceptedAt: null,
          consentSmsMarketingAcceptedAt: null,
        },
      });
    });
  }
}
