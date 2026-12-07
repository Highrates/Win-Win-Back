import type { ChatAttachmentKind, ChatConversationStatus, ChatMessageAuthorRole } from '@prisma/client';

export type SupportChatAttachmentOut = {
  id: string;
  filename: string;
  mimeType: string | null;
  kind: ChatAttachmentKind;
  inline: boolean;
};

export type SupportChatMessageOut = {
  id: string;
  conversationId: string;
  authorUserId: string | null;
  authorVisitorId: string | null;
  authorRole: ChatMessageAuthorRole;
  authorLabel: string;
  authorAvatarUrl: string | null;
  body: string;
  deletedAt: string | null;
  createdAt: string;
  attachments: SupportChatAttachmentOut[];
};

export type SupportConversationOut = {
  id: string;
  status: ChatConversationStatus;
  contactName: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  userId: string | null;
  visitorId: string | null;
  assigneeStaffUserId: string | null;
  assigneeLabel: string | null;
  pageUrl: string | null;
  pageTitle: string | null;
  lastMessageAt: string | null;
  lastCustomerMessageAt: string | null;
  createdAt: string;
  /** Есть необработанное сообщение клиента (для списка/бейджа). */
  needsStaffReply: boolean;
  /**
   * Для владельца диалога (GET /me): есть ответ staff после lastRead.
   * В admin list обычно undefined.
   */
  hasUnreadStaffReply?: boolean;
  preview: string | null;
};

export type SupportActor =
  | { kind: 'user'; userId: string; role: string }
  | { kind: 'visitor'; visitorId: string };

export type SupportVisitorJwtPayload = {
  typ: 'support_visitor';
  vid: string;
};

export interface SupportChatRealtimeEmitter {
  broadcastNewMessage(conversationId: string, payload: SupportChatMessageOut): void;
  broadcastMessageDeleted(conversationId: string, payload: { id: string }): void;
  broadcastConversationUpdated(payload: { conversationId: string }): void;
}
