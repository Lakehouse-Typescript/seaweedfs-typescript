import type { Assignment } from './client/types.js';

export type FileIdRange = Pick<Assignment, 'fid' | 'count'>;

export interface FileId {
  volumeId: number;
  key: bigint;
  cookie: number;
}

export function integer(value: number, label: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(label + ' must be an integer between ' + min + ' and ' + max);
  }
  return value;
}

const maxKey = 0xffffffffffffffffn;

/** Parse a SeaweedFS file ID. An assignment suffix advances the needle key. */
export function parseFileId(fid: string): FileId {
  const match = /^(\d{1,10}),([a-f0-9]{1,16})([a-f0-9]{8})(?:_(\d{1,10}))?$/i.exec(fid);
  if (!match) {
    throw new TypeError('Invalid SeaweedFS file ID');
  }
  const volumeId = integer(Number(match[1]), 'volumeId', 1, 0xffffffff);
  const delta = integer(Number(match[4] ?? 0), 'suffix', 0, 0xffffffff);
  const key = BigInt('0x' + match[2]) + BigInt(delta);
  if (key > maxKey) {
    throw new RangeError('File key exceeds 64 bits');
  }
  return { volumeId, key, cookie: Number.parseInt(match[3]!, 16) };
}

export function formatFileId({ volumeId, key, cookie }: FileId): string {
  integer(volumeId, 'volumeId', 1, 0xffffffff);
  integer(cookie, 'cookie', 0, 0xffffffff);
  if (typeof key !== 'bigint' || key < 0n || key > maxKey) {
    throw new RangeError('File key must fit in 64 bits');
  }
  const hex = key.toString(16);
  return volumeId + ',' + (hex.length % 2 ? '0' : '') + hex + cookie.toString(16).padStart(8, '0');
}

export function assignedFileId(assignment: FileIdRange, index: number): string {
  parseFileId(assignment.fid);
  integer(assignment.count, 'count', 1, 0xffffffff);
  integer(index, 'index', 0, assignment.count - 1);
  return index ? assignment.fid + '_' + index : assignment.fid;
}

export function normalizePath(path: string): string {
  if (
    !path ||
    !path.isWellFormed() ||
    path.includes('\\') ||
    Array.from(path).some((char) => char < ' ' || char === '\x7f')
  ) {
    throw new TypeError('Expected a valid UTF-8 filer path');
  }
  const parts = path.split('/').filter(Boolean);
  if (parts.some((part) => part === '.' || part === '..')) {
    throw new TypeError('Use a filer path without dot segments');
  }
  return '/' + parts.join('/');
}

export function filePath(path: string): string {
  const key = normalizePath(path);
  if (key === '/' || path.endsWith('/')) {
    throw new TypeError('Expected a file path');
  }
  return key;
}

export function encodedPath(path: string, directory = false): string {
  const key = normalizePath(path);
  return key.split('/').map(encodeURIComponent).join('/') + (directory && key !== '/' ? '/' : '');
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

export function parentPath(path: string): string {
  return path.slice(0, path.lastIndexOf('/')) || '/';
}

export function tagName(name: string): string {
  if (!/^[a-z0-9_-]+$/i.test(name)) {
    throw new TypeError('Expected a tag name with letters, digits, hyphens or underscores');
  }
  return 'Seaweed-' + name;
}

export function ttlSeconds(ttl: string): number {
  if (!ttl) {
    return 0;
  }
  const units: Record<string, number> = { m: 60, h: 3600, d: 86400, w: 604800, M: 2592000, y: 31536000 };
  const match = /^(\d+)([mhdwMy])$/.exec(ttl);
  if (!match) {
    throw new TypeError('Expected a TTL such as 15m, 3h or 7d');
  }
  return integer(Number(match[1]) * units[match[2]!]!, 'TTL seconds', 0, 0x7fffffff);
}

export function modeText(mode?: number): string | undefined {
  if (mode !== undefined) {
    return integer(mode, 'mode', 0, 0o7777).toString(8).padStart(4, '0');
  }
  return undefined;
}
