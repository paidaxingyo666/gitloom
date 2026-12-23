import { describe, expect, it } from 'vitest';
import type { RepoInfo } from '@/api/contract';
import { speedSearchMatcher } from '@/ui/list';
import { buildPopup, initialRow, moveRow, preferredRow } from './popupModel';
import type { PopupInput, PopupRow } from './popupModel';
import { repo } from './testRepo';

const actions = [{ id: 'git.update', text: 'Update Project…' }, null, { id: 'git.newBranch', text: 'New Branch…' }];
const input = (repos: RepoInfo[], o: Partial<PopupInput> = {}): PopupInput => ({
  actions, repos, scope: repos, showRecent: true, showTags: true, groupByPrefix: true, filterActions: true, filterRepos: true, expanded: {}, matcher: null, ...o,
});
const show = (r: PopupRow) =>
  r.type === 'separator' ? '--' : r.type === 'action' ? `!${r.action.text}` : r.type === 'repo' ? `#${r.repo.name}` : `${'  '.repeat(r.depth)}${r.type === 'group' ? `${r.expanded ? 'v' : '>'}${r.folder ? r.text : r.kind}` : r.text}`;
const lines = (i: PopupInput) => buildPopup(i).map(show);

const app = repo('app', {
  branch: 'main',
  local: ['main', 'feature/b10', 'feature/b2', 'zeta', '*alpha', 'old'],
  remote: ['origin/main', 'origin/feature/b2'],
  tags: ['v1.0'],
  recent: ['old'],
});

describe('单仓库', () => {
  it('动作、分隔线与默认展开', () => {
    expect(lines(input([app]))).toEqual([
      '!Update Project…', '--', '!New Branch…', '--',
      'vrecent', '  old',
      'vlocal', '  main', '  alpha', '  >feature', '  zeta',
      '>remote', '>tag',
    ]);
  });
  it('目录内自然排序，远程按远程名分组', () => {
    const r = lines(input([app], { expanded: { 'local/feature': true, remote: true, 'remote/origin': true } }));
    expect(r).toContain('  vfeature');
    expect(r.indexOf('    b2')).toBeLessThan(r.indexOf('    b10'));
    expect(r.slice(r.indexOf('vremote'), r.indexOf('>tag'))).toEqual(['vremote', '  vorigin', '    >feature', '    main']);
  });
  it('不分组时显示全名；关闭最近与标签', () => {
    const r = lines(input([app], { groupByPrefix: false, showRecent: false, showTags: false }));
    expect(r).toContain('  feature/b2');
    expect(r).toContain('  old');
    expect(r).not.toContain('vrecent');
    expect(r).not.toContain('>tag');
  });
  it('初始选中上一个分支，否则当前分支', () => {
    const rows = buildPopup(input([app]));
    expect(show(rows[initialRow(rows, [app])]).trim()).toBe('old');
    const none = { ...app, recentBranches: [] };
    const rows2 = buildPopup(input([none]));
    expect(show(rows2[initialRow(rows2, [none])]).trim()).toBe('main');
  });
});

describe('过滤', () => {
  const matcher = speedSearchMatcher('b2')!;
  it('展开全部命中的路径，高亮落在末段', () => {
    const rows = buildPopup(input([app], { matcher, filterActions: false }));
    expect(rows.map(show)).toEqual(['vlocal', '  vfeature', '    b2', 'vremote', '  vorigin', '    vfeature', '      b2']);
    expect(rows.find((r) => r.type === 'ref')).toMatchObject({ ranges: [[0, 2]] });
  });
  it('首选动作，其次本地分支', () => {
    const m = speedSearchMatcher('new')!;
    const rows = buildPopup(input([app], { matcher: m }));
    expect(show(rows[preferredRow(rows, m)])).toBe('!New Branch…');
    const rows2 = buildPopup(input([app], { matcher }));
    expect(rows2[preferredRow(rows2, matcher)]).toMatchObject({ group: 'local' });
  });
  it('没有命中时为空', () => expect(buildPopup(input([app], { matcher: speedSearchMatcher('qqq') }))).toEqual([]));
});

describe('多仓库', () => {
  const api = repo('api', { branch: 'main', local: ['main', 'only-api'] });
  it('只列共同分支，没有最近分组', () => {
    expect(lines(input([app, api]))).toEqual(['!Update Project…', '--', '!New Branch…', '--', '#app', '#api', '--', 'vlocal', '  main']);
  });
  it('过滤时列出各仓库自己的分支', () => {
    const r = lines(input([app, api], { matcher: speedSearchMatcher('only')! }));
    expect(r).toEqual(['#api', '  vlocal', '    only-api']);
  });
});

it('移动时循环并跳过分隔线、禁用的动作', () => {
  const rows = buildPopup(input([app], { actions: [{ id: 'a', text: 'a', disabled: true }, null, { id: 'b', text: 'b' }] }));
  expect(moveRow(rows, -1, 1)).toBe(2);
  expect(moveRow(rows, 2, -1)).toBe(rows.length - 1);
});
