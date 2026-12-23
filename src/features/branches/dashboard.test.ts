import { beforeAll, describe, expect, it } from 'vitest';
import type { RepoInfo } from '@/api/contract';
import { setLanguage } from '@/i18n';
import { speedSearchMatcher } from '@/ui/list';
import { bestMatch, buildDashboard, selectedTargets } from './dashboardModel';
import type { DashInput, DashNode } from './dashboardModel';
import { MyBranches } from './myBranches';
import { repo } from './testRepo';

beforeAll(() => setLanguage('en'));
const input = (repos: RepoInfo[], o: Partial<DashInput> = {}): DashInput => ({ repos, groupByDirectory: true, groupByRepository: false, showTags: true, matcher: null, mine: null, ...o });
const show = (nodes: readonly DashNode[], d = 0): string[] => nodes.flatMap((n) => [`${'  '.repeat(d)}${n.text}${n.note ? ` ${n.note}` : ''}`, ...show(n.children ?? [], d + 1)]);

const app = repo('app', { branch: 'main', local: ['zeta', 'main', 'fix/a', 'feature/x', '*feature/y', '*star'], remote: ['origin/main', 'origin/feature/x'], tags: ['v1'] });
const api = repo('api', { branch: 'dev', local: ['main', 'dev'] });

describe('树', () => {
  it('当前 < 收藏 < 含收藏的组 < 组 < 普通', () => {
    expect(show(buildDashboard(input([app])))).toEqual([
      'HEAD (Current Branch)',
      'Local', '  main', '  star', '  feature', '    y', '    x', '  fix', '    a', '  zeta',
      'Remote', '  origin', '    feature', '      x', '    main',
      'Tags', '  v1',
    ]);
  });
  it('关闭目录分组时显示全名，也不按远程归组', () => {
    const r = show(buildDashboard(input([app], { groupByDirectory: false, showTags: false })));
    expect(r).toContain('  origin/feature/x');
    expect(r).not.toContain('Tags');
  });
  it('只在部分仓库中的引用带仓库名；按仓库分组', () => {
    const r = show(buildDashboard(input([app, api])));
    expect(r).toContain('  zeta (app)');
    expect(r).toContain('  main');
    expect(show(buildDashboard(input([app, api], { groupByRepository: true }))).slice(1, 4)).toEqual(['Local', '  app', '    main']);
  });
  it('过滤不匹配目录名，并给出最佳项', () => {
    const matcher = speedSearchMatcher('zet')!;
    const nodes = buildDashboard(input([app], { matcher }));
    expect(show(nodes)).toEqual(['Local', '  zeta']);
    expect(bestMatch(nodes, matcher)).toBe('local:zeta');
  });
  it('按仓库分组时同名引用合并', () => {
    const local = buildDashboard(input([app, api], { groupByRepository: true }))[1];
    const mains = local.children!.flatMap((r) => r.children!).filter((n) => n.text === 'main');
    expect(selectedTargets(mains)).toEqual([{ roots: ['/p/app', '/p/api'], name: 'main', kind: 'local' }]);
  });
});

describe('我的分支', () => {
  const row = (hash: string, parents: string[], mine: boolean, ...refs: string[]) => ({ root: '/p', hash, parents, mine, refs: refs.map((name) => ({ kind: 'local' as const, name })) });
  it('只看独占提交', () => {
    const m = new MyBranches();
    // a（我）与 b（我＋他人）都从 base 分出；main 指向 base。
    m.add([row('a2', ['a1'], true, 'a'), row('b2', ['b1'], true, 'b'), row('a1', ['base'], true), row('b1', ['base'], false), row('base', [], true, 'main')]);
    expect(m.isMine('/p', 'a2')).toBe(true);
    expect(m.isMine('/p', 'b2')).toBe(false);
    // main 的提交也能从别的分支到达，没有独占提交。
    expect(m.isMine('/p', 'base')).toBe(false);
  });
  it('合并进来的提交仍算独占，分支经由合并共享后不算', () => {
    const m = new MyBranches();
    m.add([row('m', ['x', 'y'], true, 'top'), row('x', ['r'], true), row('y', ['r'], true, 'side'), row('r', [], true)]);
    expect(m.isMine('/p', 'm')).toBe(true);
    expect(m.isMine('/p', 'y')).toBe(false);
  });
});
