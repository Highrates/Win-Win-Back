import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  WsException,
} from '@nestjs/websockets';
import { UserRole } from '@prisma/client';
import type { Server, Socket } from 'socket.io';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { StaffAccessService } from '../staff/staff-access.service';
import { getOrderChatWebSocketCorsOptions } from '../order-chat/order-chat-ws-cors';
import { SupportChatService } from './support-chat.service';
import { SupportVisitorService } from './support-visitor.service';
import type { SupportActor, SupportChatMessageOut } from './support-chat.types';
import {
  ROOM_STAFF_SUPPORT_CHAT,
  SUPPORT_CHAT_SOCKET_NAMESPACE,
  roomSupportChat,
} from './support-chat.constants';

const SUPPORT_CHAT_WS_CORS = getOrderChatWebSocketCorsOptions();

@WebSocketGateway({
  namespace: SUPPORT_CHAT_SOCKET_NAMESPACE,
  cors: SUPPORT_CHAT_WS_CORS,
})
export class SupportChatGateway implements OnGatewayInit, OnGatewayConnection {
  private readonly logger = new Logger(SupportChatGateway.name);

  @WebSocketServer()
  server!: Server;

  constructor(
    private readonly jwt: JwtService,
    private readonly chat: SupportChatService,
    private readonly visitors: SupportVisitorService,
    private readonly staffAccess: StaffAccessService,
  ) {}

  afterInit(): void {
    this.chat.registerGateway(this);
  }

  async handleConnection(client: Socket): Promise<void> {
    try {
      const auth = client.handshake.auth as { token?: string } | undefined;
      const headerAuth = client.handshake.headers.authorization;
      const raw =
        auth?.token ??
        (typeof headerAuth === 'string' ? headerAuth.replace(/^Bearer\s+/i, '').trim() : '');
      if (!raw) throw new Error('no token');

      // User JWT отдельно от visitor: deny staff без секции support не должен
      // глотаться и оставлять соединение (раньше catch { /* visitor */ } это ломал).
      let userPayload: JwtPayload | null = null;
      try {
        const payload = this.jwt.verify<JwtPayload>(raw);
        if (payload?.sub && payload.role) userPayload = payload;
      } catch {
        userPayload = null;
      }

      if (userPayload) {
        if (userPayload.role === UserRole.ADMIN || userPayload.role === UserRole.MODERATOR) {
          const can = await this.staffAccess.canAccessSection(
            userPayload.sub,
            userPayload.role,
            'support',
          );
          if (!can) throw new Error('staff support access denied');
          await client.join(ROOM_STAFF_SUPPORT_CHAT);
        }
        client.data.supportActor = {
          kind: 'user',
          userId: userPayload.sub,
          role: userPayload.role,
        } satisfies SupportActor;
        return;
      }

      const visitorId = this.visitors.verifyToken(raw);
      client.data.supportActor = { kind: 'visitor', visitorId } satisfies SupportActor;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.warn(`support-chat WS reject: ${msg}`);
      client.disconnect(true);
    }
  }

  @SubscribeMessage('join_support_chat')
  async joinRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { conversationId?: string },
  ): Promise<{ ok: true }> {
    const conversationId =
      typeof body?.conversationId === 'string' ? body.conversationId.trim() : '';
    if (!conversationId) throw new WsException('conversationId required');
    const actor = client.data.supportActor as SupportActor | undefined;
    if (!actor) throw new WsException('unauthorized');
    await this.chat.verifyJoinRoom(actor, conversationId);
    await client.join(roomSupportChat(conversationId));
    return { ok: true };
  }

  @SubscribeMessage('leave_support_chat')
  async leaveRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { conversationId?: string },
  ): Promise<{ ok: true }> {
    const conversationId =
      typeof body?.conversationId === 'string' ? body.conversationId.trim() : '';
    if (!conversationId) return { ok: true };
    await client.leave(roomSupportChat(conversationId));
    return { ok: true };
  }

  broadcastNewMessage(conversationId: string, payload: SupportChatMessageOut): void {
    this.server.to(roomSupportChat(conversationId)).emit('support_chat_message', payload);
    this.server.to(ROOM_STAFF_SUPPORT_CHAT).emit('support_chat_updated', {
      conversationId,
      messageId: payload.id,
    });
  }

  broadcastMessageDeleted(conversationId: string, payload: { id: string }): void {
    this.server.to(roomSupportChat(conversationId)).emit('support_chat_message_deleted', payload);
    this.server.to(ROOM_STAFF_SUPPORT_CHAT).emit('support_chat_updated', {
      conversationId,
      messageId: payload.id,
      deleted: true,
    });
  }

  broadcastConversationUpdated(payload: { conversationId: string }): void {
    this.server.to(ROOM_STAFF_SUPPORT_CHAT).emit('support_chat_updated', payload);
    this.server
      .to(roomSupportChat(payload.conversationId))
      .emit('support_chat_updated', payload);
  }
}
