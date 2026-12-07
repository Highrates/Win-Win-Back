import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UserRole } from '@prisma/client';
import { SupportChatGateway } from './support-chat.gateway';
import { ROOM_STAFF_SUPPORT_CHAT } from './support-chat.constants';

describe('SupportChatGateway', () => {
  const jwt = { verify: vi.fn() };
  const chat = {
    registerGateway: vi.fn(),
    verifyJoinRoom: vi.fn().mockResolvedValue(undefined),
  };
  const visitors = { verifyToken: vi.fn() };
  const staffAccess = { canAccessSection: vi.fn() };

  let gateway: SupportChatGateway;
  let join: ReturnType<typeof vi.fn>;
  let leave: ReturnType<typeof vi.fn>;
  let disconnect: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    gateway = new SupportChatGateway(
      jwt as never,
      chat as never,
      visitors as never,
      staffAccess as never,
    );
    join = vi.fn().mockResolvedValue(undefined);
    leave = vi.fn().mockResolvedValue(undefined);
    disconnect = vi.fn();
  });

  function client(authToken?: string) {
    return {
      handshake: {
        auth: authToken ? { token: authToken } : {},
        headers: {},
      },
      data: {} as Record<string, unknown>,
      join,
      leave,
      disconnect,
    };
  }

  it('joins staff room when moderator has support section', async () => {
    jwt.verify.mockReturnValue({ sub: 'm1', role: UserRole.MODERATOR });
    staffAccess.canAccessSection.mockResolvedValue(true);

    const c = client('tok');
    await gateway.handleConnection(c as never);

    expect(staffAccess.canAccessSection).toHaveBeenCalledWith(
      'm1',
      UserRole.MODERATOR,
      'support',
    );
    expect(join).toHaveBeenCalledWith(ROOM_STAFF_SUPPORT_CHAT);
    expect(c.data.supportActor).toEqual({
      kind: 'user',
      userId: 'm1',
      role: UserRole.MODERATOR,
    });
    expect(disconnect).not.toHaveBeenCalled();
  });

  it('disconnects staff without support section (no visitor fallback)', async () => {
    jwt.verify.mockReturnValue({ sub: 'm1', role: UserRole.MODERATOR });
    staffAccess.canAccessSection.mockResolvedValue(false);

    await gateway.handleConnection(client('tok') as never);

    expect(visitors.verifyToken).not.toHaveBeenCalled();
    expect(join).not.toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalledWith(true);
  });

  it('accepts visitor JWT when user JWT verify fails', async () => {
    jwt.verify.mockImplementation(() => {
      throw new Error('not a user jwt');
    });
    visitors.verifyToken.mockReturnValue('v_abc');

    const c = client('visitor-tok');
    await gateway.handleConnection(c as never);

    expect(c.data.supportActor).toEqual({ kind: 'visitor', visitorId: 'v_abc' });
    expect(join).not.toHaveBeenCalled();
    expect(disconnect).not.toHaveBeenCalled();
  });

  it('disconnects on invalid token', async () => {
    jwt.verify.mockImplementation(() => {
      throw new Error('bad');
    });
    visitors.verifyToken.mockImplementation(() => {
      throw new Error('bad visitor');
    });

    await gateway.handleConnection(client('bad') as never);
    expect(disconnect).toHaveBeenCalledWith(true);
  });

  it('join_support_chat checks access then joins room', async () => {
    const c = client('tok');
    c.data.supportActor = { kind: 'visitor', visitorId: 'v1' };

    await expect(
      gateway.joinRoom(c as never, { conversationId: 'c1' }),
    ).resolves.toEqual({ ok: true });

    expect(chat.verifyJoinRoom).toHaveBeenCalledWith(
      { kind: 'visitor', visitorId: 'v1' },
      'c1',
    );
    expect(join).toHaveBeenCalledWith('supportChat:c1');
  });

  it('leave_support_chat leaves room', async () => {
    const c = client('tok');
    await expect(
      gateway.leaveRoom(c as never, { conversationId: 'c1' }),
    ).resolves.toEqual({ ok: true });
    expect(leave).toHaveBeenCalledWith('supportChat:c1');
  });
});
