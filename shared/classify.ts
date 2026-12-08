import type { ClipboardEntry, ContentKind } from './types';

const relativeWindowsPath = /^[^\\/:*?"<>|\p{Cc}]+(?:\\[^\\/:*?"<>|\p{Cc}]+)+\\?$/u;

export function classify(text: string): ContentKind {
  const value = text.trim();
  const lines = value.split(/\r?\n/).filter(Boolean);
  const isPath = (line: string) => {
    const path = line.trim().replace(/^"(.*)"$/, '$1');
    return /^(?:[a-zA-Z]:[\\/]|\\\\[^\\]+\\|\/(?:[^/\s]+\/)*[^\s]*|~\/|file:\/\/)/.test(path)
      || relativeWindowsPath.test(path);
  };
  if (lines.length && lines.every(isPath)) return 'path';
  if (lines.length && lines.every(line => {
    try { return ['http:', 'https:'].includes(new URL(line.trim()).protocol); } catch { return false; }
  })) return 'url';
  if (/^(?:\s*(?:const|let|var|import|export|function|class|interface|def|from|SELECT|CREATE TABLE)\s|\s*<\/?[a-zA-Z][^>]*>|\s*\{\s*"[^"\n]+"\s*:)/m.test(value)
    || /^```/.test(value)) return 'code';
  return 'text';
}

export function refreshEntryKind<T extends ClipboardEntry>(entry: T): T {
  if (entry.kind === 'image' || entry.aiResult) return entry;
  const kind = classify(entry.content);
  return kind === entry.kind ? entry : { ...entry, kind };
}

export function titleOf(content: string, kind: ContentKind): string {
  if (kind === 'image') return '剪贴板图片';
  if (kind === 'url') {
    try { return new URL(content.trim().split('\n')[0]).hostname.replace(/^www\./, ''); } catch { /* use text */ }
  }
  if (kind === 'path') return content.trim().split(/[\\/]/).filter(Boolean).at(-1) || content;
  return content.trim().split('\n').find(Boolean)?.slice(0, 80) || '空白文本';
}
