export const SUPPORT_CHAT_SOCKET_NAMESPACE = '/support-chat';
export const ROOM_STAFF_SUPPORT_CHAT = 'staffSupportChat';

export const CHAT_MESSAGES_PAGE_DEFAULT = 50;
export const CHAT_MESSAGES_PAGE_MAX = 100;

export const SUPPORT_CHAT_POST_BODY_MAX_CHARS = 12000;
export const SUPPORT_CHAT_ATTACHMENTS_MAX = 12;
export const SUPPORT_CHAT_ATTACHMENT_REFS_PAYLOAD_MAX_CHARS = 65536;
export const SUPPORT_CHAT_UPLOAD_MAX_FILE_BYTES = 35 * 1024 * 1024;

/** Удалить сообщение можно только в течение этого окна после `createdAt` (как order-chat). */
export const SUPPORT_CHAT_DELETE_WITHIN_MS = 24 * 60 * 60 * 1000;

/**
 * Пауза между email-уведомлениями по одному диалогу и направлению
 * (CUSTOMER→staff / STAFF→клиент), чтобы серия сообщений не спамила почту.
 */
export const SUPPORT_CHAT_EMAIL_NOTIFY_COOLDOWN_MS = 5 * 60 * 1000;

export const SUPPORT_VISITOR_COOKIE = 'ww_support_vid';
export const SUPPORT_VISITOR_JWT_TYP = 'support_visitor';
/** Срок visitor JWT (сек). */
export const SUPPORT_VISITOR_TOKEN_TTL_SEC = 60 * 60 * 24 * 30;

export function roomSupportChat(conversationId: string): string {
  return `supportChat:${conversationId}`;
}

export function supportChatObjectPrefix(conversationId: string): string {
  return `objects/chat/support/${conversationId}/`;
}
