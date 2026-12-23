import { describe, expect, it } from 'vitest';
import type { RefLabel, RepoInfo } from '@/api/contract';
import { groupRefs, layoutRefs, shortenRef } from './refs';

const repo = { branch: 'main', remotes: [{ name: 'origin', url: '' }], localBranches: [{ name: 'main', tracking: { upstream: 'origin/main' } }, { name: 'dev', tracking: { upstream: 'origin/develop' } }] } as unknown as RepoInfo;
const head: RefLabel = { kind: 'head', name: 'HEAD' };
const main: RefLabel = { kind: 'local', name: 'main', current: true };
const omain: RefLabel = { kind: 'remote', name: 'origin/main' };
const tag = (name: string): RefLabel => ({ kind: 'tag', name });

describe('groupRefs', () => {
  it('当前分支与其跟踪分支合并，HEAD 并入首组', () => {
    expect(groupRefs([head, main, omain], repo, false, false)).toEqual([{ name: 'origin & main', icons: ['head', 'local', 'remote'], detached: undefined }]);
  });
  it('跟踪名不同也按跟踪信息配对', () => {
    expect(groupRefs([{ kind: 'local', name: 'dev' }, { kind: 'remote', name: 'origin/develop' }], repo, false, false)[0].name).toBe('origin/develop & dev');
  });
  it('当前分支组在前，其余跟踪组其次，标签合成一组', () => {
    const g = groupRefs([head, main, { kind: 'local', name: 'x' }, { kind: 'remote', name: 'origin/x' }, { kind: 'remote', name: 'origin/y' }, tag('v1'), tag('v2')], repo, false, true);
    expect(g.map((x) => x.name)).toEqual(['main', 'origin & x', 'origin/y', 'v1']);
    expect(g[3].icons).toEqual(['tag', 'tag']);
  });
  it('紧凑模式合成一组；只有标签且不显示标签名时为空名', () => {
    expect(groupRefs([head, main, tag('v1')], repo, true, false)).toEqual([{ name: 'main', icons: ['head', 'local', 'tag'], detached: undefined }]);
    expect(groupRefs([tag('v1')], repo, true, false)[0].name).toBe('');
    expect(groupRefs([tag('v1')], repo, true, true)[0].name).toBe('v1');
  });
  it('游离 HEAD 单独一组', () => {
    const g = groupRefs([head, tag('v1')], { ...repo, branch: null }, true, false);
    expect(g[0].detached).toBe(true);
    expect(g[1].icons).toEqual(['tag']);
  });
});

describe('大量引用', () => {
  it('两个本地分支跟踪同一远程分支时只配对一次', () => {
    const r = { ...repo, localBranches: [{ name: 'a', tracking: { upstream: 'origin/x' } }, { name: 'b', tracking: { upstream: 'origin/x' } }] } as unknown as RepoInfo;
    const g = groupRefs([{ kind: 'local', name: 'a' }, { kind: 'local', name: 'b' }, { kind: 'remote', name: 'origin/x' }], r, false, false);
    expect(g.map((x) => x.name)).toEqual(['origin/x & a', 'b']);
  });
  it('读取引用的次数随数量线性增长', () => {
    let reads = 0;
    // 数读取次数而不计时：机器繁忙时耗时比值没有意义。
    const counted = (kind: RefLabel['kind'], name: string) => ({ get kind() { return reads++, kind; }, get name() { return reads++, name; } }) as RefLabel;
    const count = (n: number) => {
      const names = Array.from({ length: n }, (_, i) => `feature/${i}`);
      const refs = [...names.map((x) => counted('local', x)), ...names.map((x) => counted('remote', `origin/${x}`)), ...names.map((x) => counted('tag', `t/${x}`))];
      const info = { ...repo, localBranches: names.map((name, i) => ({ name, tracking: i % 2 ? { upstream: `origin/${name}` } : undefined })) } as unknown as RepoInfo;
      reads = 0;
      expect(groupRefs(refs, info, false, false)).toHaveLength(n + 1);
      return reads;
    };
    // 规模增大 10 倍，平方级会接近 100 倍。
    expect(count(2000)).toBeLessThan(count(200) * 12);
  });
});

describe('缩短', () => {
  const measure = (s: string) => s.length;
  it('不超过 22 个字符不缩短', () => expect(shortenRef('feature/short', 1, measure)).toBe('feature/short'));
  it('先去掉前缀', () => expect(shortenRef('feature-group/some-branch-name', 24, measure)).toBe('../some-branch-name'));
  it('再省略末尾且不短于 22', () => {
    const s = shortenRef('feature/a-very-long-branch-name-that-does-not-fit', 5, measure);
    expect(s).toHaveLength(22);
    expect(s.endsWith('…')).toBe(true);
  });
  it('紧凑模式下名称会占去大半列宽时只留图标', () => {
    const groups = [{ name: 'origin/main', icons: ['remote' as const] }];
    const at = (column: number, free: number) => layoutRefs(groups, { compact: true, free, column, graph: 0, size: 5, measure }).groups[0].text;
    expect(at(200, -40)).toBe('origin/main');
    expect(at(20, -10)).toBe('');
    expect(at(20, 60)).toBe('origin/main');
  });
  it('放不下的分组并成图标', () => {
    const groups = ['aaaaaaaaaa', 'bbbbbbbbbb', 'cccccccccc'].map((name) => ({ name, icons: ['local' as const] }));
    const l = layoutRefs(groups, { compact: false, free: 0, column: 60, graph: 0, size: 5, measure });
    expect(l.groups.map((g) => g.text)).toEqual(['aaaaaaaaaa', '']);
    expect(l.groups[1].icons).toEqual(['local', 'local']);
  });
});
