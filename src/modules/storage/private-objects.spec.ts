import { describe, expect, it } from 'vitest';
import {
  isObjectKeyUnderPrefix,
  isPrivateObjectKey,
  normalizeObjectStorageKey,
} from './private-objects';

describe('normalizeObjectStorageKey / isObjectKeyUnderPrefix', () => {
  it('collapses .. and rejects escape above root', () => {
    expect(normalizeObjectStorageKey('objects/chat/a/../b/c')).toBe('objects/chat/b/c');
    expect(normalizeObjectStorageKey('objects/chat/support/c1/%2e%2e/x')).toBe(
      'objects/chat/support/x',
    );
    expect(normalizeObjectStorageKey('../etc/passwd')).toBeNull();
    expect(normalizeObjectStorageKey('')).toBeNull();
  });

  it('blocks prefix/../other as under conversation prefix', () => {
    const prefix = 'objects/chat/support/c1/';
    const traversal = `${prefix}../../../objects/chat/support/OTHER/secret.pdf`;
    expect(isObjectKeyUnderPrefix(traversal, prefix)).toBe(false);
    expect(
      isObjectKeyUnderPrefix('objects/chat/support/c1/ab/file.pdf', prefix),
    ).toBe(true);
    // без normalize startsWith(prefix) пропустил бы traversal
    expect(traversal.startsWith(prefix)).toBe(true);
  });

  it('does not treat sibling prefix as under (c1 vs c1-evil)', () => {
    expect(
      isObjectKeyUnderPrefix('objects/chat/support/c1-evil/x.pdf', 'objects/chat/support/c1/'),
    ).toBe(false);
  });

  it('isPrivateObjectKey still matches chat keys after traversal normalize', () => {
    expect(isPrivateObjectKey('objects/chat/orders/o1/a.pdf')).toBe(true);
    expect(isPrivateObjectKey('objects/library/a.pdf')).toBe(false);
  });
});
