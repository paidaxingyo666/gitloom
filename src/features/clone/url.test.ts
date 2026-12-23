import { describe, expect, it } from 'vitest';
import { directoryNameFromUrl, isClipboardRepository, isValidUrl, withoutPassword } from './url';

describe('clone url', () => {
  it.each([
    ['https://github.com/a/repo.git', 'repo'], ['git@github.com:a/repo.git', 'repo'], ['git@host:repo', 'repo'], ['ssh://git@h:22/x/y/', 'y'],
    ['/srv/git/shop.git/', 'shop'], ['C:\\repos\\shop', 'shop'], ['https://github.com', ''], ['', ''], ['file:///a/b.git', 'b'], ['https://h/a/b?x=1', 'b'], ['https://h/a/b*c', 'b_c'],
  ])('%s → %s', (u, n) => expect(directoryNameFromUrl(u)).toBe(n));
  it('校验', () => {
    for (const ok of ['https://h/a/b', 'git@h:a/b.git', '/a/b', '~/x', 'C:\\a', 'host:path/repo', '../x']) expect(isValidUrl(ok), ok).toBe(true);
    for (const bad of ['', '--upload-pack=x', 'ext::sh -c id', 'fd::3', 'hello', 'a\nb']) expect(isValidUrl(bad), bad).toBe(false);
  });
  it('剪贴板预填只认仓库地址', () => {
    expect(isClipboardRepository('https://github.com/a/b')).toBe(true);
    expect(isClipboardRepository('https://github.com/a/b/issues/3')).toBe(false);
    expect(isClipboardRepository('https://news.example.com/article')).toBe(false);
    expect(isClipboardRepository('git@h:a/b')).toBe(true);
  });
  it('历史不保留密码与令牌', () => {
    expect(withoutPassword('https://u:tok@h/a')).toBe('https://h/a');
    expect(withoutPassword('https://token@h/a')).toBe('https://h/a');
    expect(withoutPassword('ssh://git@h/a')).toBe('ssh://git@h/a');
    expect(withoutPassword('git@h:a/b')).toBe('git@h:a/b');
  });
});
