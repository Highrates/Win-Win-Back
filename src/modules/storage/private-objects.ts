import { posix } from 'path';

/**
 * Ключи с персональными файлами покупателей: вложения чатов заказов/подборов
 * и все файлы заявок на подбор (вложения + фото-референсы позиций).
 * Не раздаются публично (ни статикой /uploads, ни из публичного bucket) — только через GET /files/:ref.
 */
const PRIVATE_KEY_PATTERNS: readonly RegExp[] = [
  /^objects\/chat\//,
  /^objects\/sourcing-requests\//,
];

/**
 * Decode + posix.normalize без смены регистра (S3/Linux case-sensitive).
 * `null` — пустой ключ или путь, который после normalize уходит «выше» виртуального корня (`..`).
 */
export function normalizeObjectStorageKey(key: string): string | null {
  let decoded = key.replace(/^\/+/, '');
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    /* оставляем как есть */
  }
  // Сентинел: `../x` → `/x` не под `/__root__/`, в отличие от голого posix.normalize('/../x').
  const marker = '/__root__/';
  const normalized = posix.normalize(`${marker}${decoded.replace(/\\/g, '/')}`);
  if (!normalized.startsWith(marker)) return null;
  const out = normalized.slice(marker.length);
  if (!out || out === '.' || out.split('/').includes('..')) return null;
  return out;
}

/** Ключ лежит строго в директории `prefix` (после normalize; `..` в mid-path не проходят). */
export function isObjectKeyUnderPrefix(key: string, prefix: string): boolean {
  const k = normalizeObjectStorageKey(key);
  if (!k) return false;
  const pBase = normalizeObjectStorageKey(prefix.replace(/\/+$/, ''));
  if (!pBase) return false;
  return k === pBase || k.startsWith(`${pBase}/`);
}

/** Нормализация + lower для матча приватных префиксов (macOS / Windows). */
function normalizeKeyForPrivateMatch(key: string): string {
  return (normalizeObjectStorageKey(key) ?? '').toLowerCase();
}

export function isPrivateObjectKey(key: string): boolean {
  const k = normalizeKeyForPrivateMatch(key);
  return PRIVATE_KEY_PATTERNS.some((re) => re.test(k));
}

/** Префиксы для листинга при переносе старых объектов в приватный bucket. */
export const PRIVATE_OBJECT_LIST_PREFIXES = ['objects/chat/', 'objects/sourcing-requests/'] as const;
