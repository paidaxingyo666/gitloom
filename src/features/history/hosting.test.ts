import { describe, expect, it } from 'vitest';
import { parseHosted } from './hosting';

const commit = (u: string) => parseHosted(u)?.commit('abc');

describe('托管网站链接', () => {
  it('识别各种远程地址写法', () => {
    const gh = 'https://github.com/o/r/commit/abc';
    for (const u of ['https://github.com/o/r.git', 'https://user:tok@github.com/o/r', 'git@github.com:o/r.git', 'ssh://git@github.com/o/r.git', 'ssh://git@ssh.github.com:443/o/r.git', 'git://github.com/o/r/', 'github-work:o/r.git'])
      expect(commit(u), u).toBe(gh);
    expect(commit('git@gitlab.com:group/sub/r.git')).toBe('https://gitlab.com/group/sub/r/-/commit/abc');
    expect(commit('ssh://git@gitlab.corp.cn:2222/g/r.git')).toBe('https://gitlab.corp.cn/g/r/-/commit/abc');
    expect(commit('http://gitlab.local:8080/g/r.git')).toBe('http://gitlab.local:8080/g/r/-/commit/abc');
    expect(commit('git@bitbucket.org:o/r.git')).toBe('https://bitbucket.org/o/r/commits/abc');
    expect(commit('https://gitee.com/o/r.git')).toBe('https://gitee.com/o/r/commit/abc');
    expect(commit('git@ssh.dev.azure.com:v3/org/My%20Proj/r')).toBe('https://dev.azure.com/org/My%20Proj/_git/r/commit/abc');
  });
  it('无法识别的地址不提供', () => {
    for (const u of ['/srv/github/o/r.git', '../r.git', 'file:///x/github.com/r', 'C:\\github\\r', 'C:/github/r', 'git@example.com:o/r.git', '', 'github.com:r'])
      expect(parseHosted(u), u).toBeNull();
  });
  it('文件链接转义路径并带行号', () => {
    const f = { rev: 'abc', path: 'a b/中#1.ts', lines: [2, 5] as [number, number] };
    const p = 'a%20b/%E4%B8%AD%231.ts';
    expect(parseHosted('git@github.com:o/r')!.file(f)).toBe(`https://github.com/o/r/blob/abc/${p}#L3-L5`);
    expect(parseHosted('git@gitlab.com:o/r')!.file({ ...f, lines: [2, 3] })).toBe(`https://gitlab.com/o/r/-/blob/abc/${p}#L3`);
    expect(parseHosted('git@bitbucket.org:o/r')!.file(f)).toBe(`https://bitbucket.org/o/r/src/abc/${p}#lines-3:5`);
    expect(parseHosted('git@github.com:o/r')!.file({ rev: 'abc', path: 'src', directory: true })).toBe('https://github.com/o/r/tree/abc/src');
  });
});
