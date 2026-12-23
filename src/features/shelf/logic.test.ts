import { beforeAll, describe, expect, it } from 'vitest';
import type { ParsedPatchFile } from '@/api/contract';
import { setLanguage } from '@/i18n';
import { isMoved, isValid, pin, remap, resultOf, stripped, toRow, type Env } from './applyRows';
import { defaultBase, deletedText, freeName, locate, mappingOf, maxStrip, patchName, reasonText, relativeTo, resolveAbs, suggestFileName, targetOf } from './logic';

beforeAll(() => setLanguage('en'));

const file = (p: Partial<ParsedPatchFile>): ParsedPatchFile => ({ index: 0, oldPath: 'a/b/c.txt', newPath: 'a/b/c.txt', status: 'modified', binary: false, hunks: 1, target: null, strip: 0, applicable: 'ok', ...p });

describe('路径', () => {
  it('相对路径区分平台大小写与分隔符', () => {
    expect(relativeTo('/r', '/r/a/b', false)).toBe('a/b');
    expect(relativeTo('/r', '/r', false)).toBe('');
    expect(relativeTo('/r', '/rx/a', false)).toBeNull();
    expect(relativeTo('/r', '/R/a', false)).toBeNull();
    expect(relativeTo('C:\\Repo', 'c:/repo/A/b', true)).toBe('A/b');
  });
  it('嵌套仓库取最深的', () => {
    expect(locate(['/p', '/p/sub'], '/p/sub/x', false)).toEqual({ root: '/p/sub', path: 'x' });
    expect(locate(['/p'], '/q/x', false)).toBeNull();
  });
  it('解析 ..', () => {
    expect(resolveAbs('/a/b', '../c/./d')).toBe('/a/c/d');
    expect(resolveAbs('C:\\a', 'b\\c')).toBe('C:/a/b/c');
  });
});

describe('补丁映射', () => {
  it('由目标反推基准目录，再得到同一目标', () => {
    for (const [target, strip, base] of [['a/b/c.txt', 0, '/r'], ['x/b/c.txt', 1, '/r/x'], ['c.txt', 2, '/r']] as const) {
      const f = file({ target: { root: '/r', path: target }, strip });
      const m = mappingOf(f);
      expect(m).toEqual({ base, strip });
      expect(targetOf(f, m, ['/r'], false)).toEqual({ root: '/r', path: target });
    }
  });
  it('仓库根在补丁基准之下', () => {
    const f = file({ target: { root: '/p/a', path: 'b/c.txt' } });
    const m = mappingOf(f);
    expect(m.base).toBe('/p');
    expect(targetOf(f, m, ['/p/a'], false)).toEqual({ root: '/p/a', path: 'b/c.txt' });
  });
  it('指向仓库外或没有基准时没有目标', () => {
    expect(targetOf(file({}), { base: '/q', strip: 0 }, ['/r'], false)).toBeNull();
    expect(targetOf(file({}), { base: null, strip: 0 }, ['/r'], false)).toBeNull();
    expect(maxStrip(file({}))).toBe(2);
  });
});

describe('名称', () => {
  it('变更列表名取 Subject，忽略正文里的', () => {
    expect(patchName('Subject: [PATCH] Fix it\n---\ndiff --git a/x b/x\n')).toBe('Fix it');
    expect(patchName('Subject: [PATCH 1/2] Fix\n')).toBe('Fix');
    expect(patchName('diff --git a/x b/x\nSubject: no\n', '/tmp/my_fix.v2.patch')).toBe('my fix.v2');
  });
  it('文件名合法', () => {
    expect(suggestFileName('feat: a/b\nbody', 'patch')).toBe('feat__a_b_body.patch');
    expect(suggestFileName('changes.patch', 'diff')).toBe('changes.diff');
    expect(suggestFileName('  ', 'patch')).toBe('unnamed.patch');
    expect(suggestFileName('CON', 'patch')).toBe('CON_.patch');
    expect(suggestFileName('x'.repeat(300), 'patch').length).toBeLessThanOrEqual(100);
  });
  it('重名与基准目录', () => {
    expect(freeName('a', ['a', 'a (1)'])).toBe('a (2)');
    expect(defaultBase(['/r', '/r'], '/p')).toBe('/r');
    expect(defaultBase(['/r', '/s'], '/p')).toBe('/p');
  });
});

it('删除通知的主语', () => {
  expect(deletedText(1, [])).toBe('one file');
  expect(deletedText(3, ['X'])).toBe("3 files and the 'X' changelist");
  expect(deletedText(0, ['X', 'Y'])).toBe('2 changelists');
});

describe('应用补丁的行', () => {
  const env: Env = { roots: ['/r'], win: false, fallback: '/r' };
  it('没有匹配时落在缺省目录；剥离与还原不越界', () => {
    let r = toRow(file({ applicable: 'missingBase' }), env);
    expect(r.target).toEqual({ root: '/r', path: 'a/b/c.txt' });
    expect(isValid(r)).toBe(false);
    expect(stripped(r, 'down')).toBe(0);
    expect(stripped(r, 'all')).toBe(2);
    r = remap(r, { ...r.mapping, strip: stripped(r, 'up') }, env);
    expect(r.target?.path).toBe('b/c.txt');
    expect(isMoved(r)).toBe(true);
  });
  it('指定基准文件：同名时推出目录，改名时固定到该文件', () => {
    const r = toRow(file({}), env);
    expect(pin(r, { root: '/r', path: 'x/b/c.txt' }, env)).toMatchObject({ mapping: { base: '/r/x', strip: 1 }, target: { path: 'x/b/c.txt' }, pinned: undefined });
    expect(pin(r, { root: '/r', path: 'x/d.txt' }, env)).toMatchObject({ pinned: { path: 'x/d.txt' }, target: { path: 'x/d.txt' } });
  });
  it('重命名按新路径显示，目标仍是原文件', () => {
    const r = toRow(file({ status: 'renamed', newPath: 'a/b/d.txt', target: { root: '/r', path: 'a/b/c.txt' } }), env);
    expect(r.target?.path).toBe('a/b/c.txt');
    expect(resultOf(r, env)?.path).toBe('a/b/d.txt');
  });
});

it('换行符不符有专门的说明，未知原因保留原始消息', () => {
  expect(reasonText('lineEndings', 'raw')).toMatch(/line endings/);
  expect(reasonText('other', 'raw')).toBe('raw');
});
