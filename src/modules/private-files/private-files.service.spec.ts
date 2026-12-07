import { Readable } from 'stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NotFoundException } from '@nestjs/common';
import { PrivateFilesService } from './private-files.service';

describe('PrivateFilesService', () => {
  const prisma = {
    chatAttachment: { findFirst: vi.fn() },
    sourcingRequestAttachment: { findFirst: vi.fn() },
    sourcingRequestItemImage: { findFirst: vi.fn() },
    orderDocument: { findFirst: vi.fn() },
  };
  const storage = {
    tryPublicUrlToKey: vi.fn((url: string) =>
      url.startsWith('https://s3/') ? url.slice('https://s3/'.length) : null,
    ),
    openObjectStream: vi.fn(),
  };
  const staffAccess = {
    canAccessOrdersSection: vi.fn(),
    canAccessSection: vi.fn(),
  };
  const customer = { userId: 'u1', role: 'USER' };

  let service: PrivateFilesService;

  beforeEach(() => {
    vi.clearAllMocks();
    staffAccess.canAccessOrdersSection.mockResolvedValue(true);
    staffAccess.canAccessSection.mockResolvedValue(false);
    service = new PrivateFilesService(prisma as never, storage as never, staffAccess as never);
  });

  it('streams an owned chat file; pdf opens inline', async () => {
    prisma.chatAttachment.findFirst.mockResolvedValue({
      fileUrl: 'https://s3/objects/chat/orders/o1/abc.pdf',
      filename: 'КП.pdf',
      mimeType: 'application/pdf',
    });
    storage.openObjectStream.mockResolvedValue({ body: Readable.from(['x']), contentType: null, contentLength: 1 });

    const file = await service.open(customer, 'chat:a1');

    const where = JSON.stringify(prisma.chatAttachment.findFirst.mock.calls[0][0].where);
    expect(where).toContain('"userId":"u1"');
    expect(where).toContain('"deletedAt":null');
    expect(where).toContain('retentionPurgesAt');
    expect(where).toContain('SUPPORT');
    expect(storage.openObjectStream).toHaveBeenCalledWith('objects/chat/orders/o1/abc.pdf');
    expect(file).toMatchObject({ kind: 'stream', filename: 'КП.pdf', contentType: 'application/pdf', inline: true });
    expect(staffAccess.canAccessOrdersSection).not.toHaveBeenCalled();
  });

  it('chat images open inline, office files download', async () => {
    storage.openObjectStream.mockResolvedValue({ body: Readable.from(['x']), contentType: null, contentLength: null });
    prisma.chatAttachment.findFirst.mockResolvedValueOnce({
      fileUrl: 'https://s3/objects/chat/orders/o1/p.png',
      filename: 'photo.png',
      mimeType: 'image/png',
    });
    expect(await service.open(customer, 'chat:img')).toMatchObject({ inline: true, contentType: 'image/png' });

    prisma.sourcingRequestAttachment.findFirst.mockResolvedValue({
      url: 'https://s3/objects/sourcing-requests/s1/attachments/f.docx',
      filename: 'tz.docx',
      mimeType: null,
    });
    expect(await service.open(customer, 'sourcing:r1')).toMatchObject({
      kind: 'stream',
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      inline: false,
    });
  });

  it('staff with orders access opens sourcing without owner filter', async () => {
    prisma.sourcingRequestAttachment.findFirst.mockResolvedValue({
      url: 'https://s3/objects/sourcing-requests/s1/attachments/f.pdf',
      filename: 'f.pdf',
      mimeType: 'application/pdf',
    });
    storage.openObjectStream.mockResolvedValue({ body: Readable.from(['x']), contentType: null, contentLength: null });

    await service.open({ userId: 'staff1', role: 'MODERATOR' }, 'sourcing:r1');

    expect(staffAccess.canAccessOrdersSection).toHaveBeenCalledWith('staff1', 'MODERATOR');
    expect(prisma.sourcingRequestAttachment.findFirst.mock.calls[0][0].where).toEqual({ id: 'r1' });
  });

  it('staff with only orders cannot open SUPPORT chat via staff blanket', async () => {
    staffAccess.canAccessOrdersSection.mockResolvedValue(true);
    staffAccess.canAccessSection.mockResolvedValue(false);
    prisma.chatAttachment.findFirst.mockResolvedValue(null);

    await expect(
      service.open({ userId: 'staff1', role: 'MODERATOR' }, 'chat:sup1'),
    ).rejects.toBeInstanceOf(NotFoundException);

    const where = prisma.chatAttachment.findFirst.mock.calls[0][0].where;
    const or = where.message.conversation.AND[1].OR as Array<Record<string, unknown>>;
    const staffSupportBlanket = or.some(
      (clause) =>
        clause.kind === 'SUPPORT' &&
        !('userId' in clause) &&
        !('visitorId' in clause),
    );
    expect(staffSupportBlanket).toBe(false);
    expect(staffAccess.canAccessSection).toHaveBeenCalledWith('staff1', 'MODERATOR', 'support');
  });

  it('staff with support section gets SUPPORT blanket access', async () => {
    staffAccess.canAccessOrdersSection.mockResolvedValue(false);
    staffAccess.canAccessSection.mockResolvedValue(true);
    prisma.chatAttachment.findFirst.mockResolvedValue({
      fileUrl: 'https://s3/objects/chat/support/c1/a.pdf',
      filename: 'a.pdf',
      mimeType: 'application/pdf',
    });
    storage.openObjectStream.mockResolvedValue({ body: Readable.from(['x']), contentType: null, contentLength: 1 });

    await service.open({ userId: 'staff2', role: 'MODERATOR' }, 'chat:sup1');

    const where = prisma.chatAttachment.findFirst.mock.calls[0][0].where;
    const or = where.message.conversation.AND[1].OR as Array<Record<string, unknown>>;
    expect(
      or.some(
        (clause) =>
          clause.kind === 'SUPPORT' && !('userId' in clause) && !('visitorId' in clause),
      ),
    ).toBe(true);
    expect(
      or.some((clause) => clause.kind === 'ORDER' && !('order' in clause)),
    ).toBe(false);
  });

  it('visitor can open own SUPPORT chat attachment', async () => {
    prisma.chatAttachment.findFirst.mockResolvedValue({
      fileUrl: 'https://s3/objects/chat/support/c1/p.png',
      filename: 'p.png',
      mimeType: 'image/png',
    });
    storage.openObjectStream.mockResolvedValue({ body: Readable.from(['x']), contentType: null, contentLength: 1 });

    await service.open({ visitorId: 'v_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }, 'chat:a1');

    const where = JSON.stringify(prisma.chatAttachment.findFirst.mock.calls[0][0].where);
    expect(where).toContain('"kind":"SUPPORT"');
    expect(where).toContain('"visitorId":"v_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"');
  });

  it('visitor cannot open sourcing files', async () => {
    await expect(
      service.open({ visitorId: 'v_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }, 'sourcing:r1'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.sourcingRequestAttachment.findFirst).not.toHaveBeenCalled();
  });

  it('opens sourcing item reference images via the same sourcing: prefix', async () => {
    prisma.sourcingRequestAttachment.findFirst.mockResolvedValue(null);
    prisma.sourcingRequestItemImage.findFirst.mockResolvedValue({
      url: 'https://s3/objects/sourcing-requests/s1/items/i1/ref.jpg',
      filename: 'кухня.jpg',
      mimeType: 'image/jpeg',
    });
    storage.openObjectStream.mockResolvedValue({ body: Readable.from(['x']), contentType: null, contentLength: 1 });

    const file = await service.open(customer, 'sourcing:img1');

    expect(prisma.sourcingRequestItemImage.findFirst.mock.calls[0][0].where).toEqual({
      id: 'img1',
      item: { request: { userId: 'u1' } },
    });
    expect(storage.openObjectStream).toHaveBeenCalledWith('objects/sourcing-requests/s1/items/i1/ref.jpg');
    expect(file).toMatchObject({ inline: true, contentType: 'image/jpeg', filename: 'кухня.jpg' });
  });

  it('staff without orders access is treated as a customer for order-doc', async () => {
    staffAccess.canAccessOrdersSection.mockResolvedValue(false);
    prisma.orderDocument.findFirst.mockResolvedValue(null);

    await expect(service.open({ userId: 'staff2', role: 'MODERATOR' }, 'order-doc:d1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(JSON.stringify(prisma.orderDocument.findFirst.mock.calls[0][0].where)).toContain('"userId":"staff2"');
  });

  it('names order documents by kind and redirects for external URLs', async () => {
    prisma.orderDocument.findFirst.mockResolvedValue({ kind: 'invoice', url: 'https://bank.example/inv-1.pdf' });

    const file = await service.open(customer, 'order-doc:d1');

    expect(file).toEqual({ kind: 'redirect', url: 'https://bank.example/inv-1.pdf' });
    expect(storage.openObjectStream).not.toHaveBeenCalled();
  });

  it('returns 404 for foreign, unknown, malformed ids and missing objects', async () => {
    prisma.chatAttachment.findFirst.mockResolvedValue(null);
    await expect(service.open({ userId: 'u2', role: 'USER' }, 'chat:a1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.open(customer, 'nope')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.open(customer, 'other:1')).rejects.toBeInstanceOf(NotFoundException);

    prisma.chatAttachment.findFirst.mockResolvedValue({
      fileUrl: 'https://s3/objects/chat/orders/o1/gone.pdf',
      filename: 'gone.pdf',
      mimeType: 'application/pdf',
    });
    storage.openObjectStream.mockResolvedValue(null);
    await expect(service.open(customer, 'chat:a1')).rejects.toBeInstanceOf(NotFoundException);
  });
});
