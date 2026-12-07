import {
  ArrayMaxSize,
  IsArray,
  IsEmail,
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ChatAttachmentKind, ChatConversationStatus } from '@prisma/client';
import {
  SUPPORT_CHAT_ATTACHMENTS_MAX,
  SUPPORT_CHAT_POST_BODY_MAX_CHARS,
} from '../support-chat.constants';

export class SupportChatAttachmentRefDto {
  @IsString()
  @MaxLength(2048)
  fileUrl!: string;

  @IsString()
  @MaxLength(512)
  filename!: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  mimeType?: string;

  @IsEnum(ChatAttachmentKind)
  kind!: ChatAttachmentKind;
}

export class PostSupportChatMessageDto {
  @IsOptional()
  @IsString()
  @MaxLength(SUPPORT_CHAT_POST_BODY_MAX_CHARS)
  body?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(SUPPORT_CHAT_ATTACHMENTS_MAX)
  @ValidateNested({ each: true })
  @Type(() => SupportChatAttachmentRefDto)
  attachments?: SupportChatAttachmentRefDto[];

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  pageUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  pageTitle?: string;
}

export class EnsureSupportConversationDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  contactName?: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(320)
  contactEmail?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  contactPhone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  pageUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  pageTitle?: string;
}

export class MintVisitorSessionDto {
  /**
   * Remint того же visitorId — только вместе с `Authorization: Bearer <visitor JWT>`
   * на этот id. Без токена поле игнорируется / отвергается: публичный remint по id запрещён.
   */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  visitorId?: string;
}

/** Merge guest → user: нужен visitor JWT как доказательство владения cookie-сессией. */
export class MergeSupportVisitorDto {
  @IsString()
  @MinLength(16)
  @MaxLength(4096)
  visitorToken!: string;
}

export class SupportAdminListQueryDto {
  @IsOptional()
  @IsIn(['OPEN', 'CLOSED', 'ALL'])
  status?: 'OPEN' | 'CLOSED' | 'ALL';

  @IsOptional()
  @IsIn(['mine', 'unassigned', 'all'])
  assignee?: 'mine' | 'unassigned' | 'all';

  @IsOptional()
  @IsString()
  @MaxLength(200)
  q?: string;
}

export class SupportAssignDto {
  /** null / omit to unassign; "me" or staff user id */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  assigneeStaffUserId?: string | null;
}

export class SupportStatusDto {
  @IsEnum(ChatConversationStatus)
  status!: ChatConversationStatus;
}
