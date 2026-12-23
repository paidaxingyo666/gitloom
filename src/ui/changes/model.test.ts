import { describe, expect, it } from 'vitest';
import type { FileStatus } from '@/api/contract';
import { ChangesTreeController } from './controller';
import { nodeStates, toggleInclusion } from './inclusion';
import { buildChangesTree, comparePaths, diffChain, groupNodeId, itemKey, itemsUnder, originOf, relativePath, type ChangeItem, type ChangesGroup, type ChangesNode, type Grouping } from './model';

const R = '/w/app';
const R2 = '/w/lib';
const f = (path: string, status: FileStatus = 'modified', root = R, more: Partial<ChangeItem> = {}): ChangeItem => ({ root, path, status, ...more });
const one = [{ root: R, name: 'app' }];
const two = [...one, { root: R2, name: 'lib' }];
const dir: Grouping = { directory: true, repository: true };
const flat: Grouping = { directory: false, repository: true };
const show = (nodes: readonly ChangesNode[], pad = ''): string[] => nodes.flatMap((n) => [`${pad}${n.type}:${n.label}${n.parentPath ? ` (${n.parentPath})` : ''}${n.item ? '' : ` [${n.fileCount}]`}`, ...show(n.children ?? [], `${pad}  `)]);

describe('buildChangesTree', () => {
  it('collapses single-child directory chains', () => {
    const t = buildChangesTree({ items: [f('src/main/java/B.java'), f('src/main/java/A.java')], grouping: dir, repos: one });
    expect(show(t)).toEqual(['dir:src/main/java [2]', '  file:A.java', '  file:B.java']);
    expect(t[0].aliases).toHaveLength(3);
  });
  it('sorts directories first and shows labels relative to the parent directory', () => {
    const t = buildChangesTree({ items: [f('README.md'), f('src/z/x/1.ts'), f('src/a10.ts'), f('src/a2.ts'), f('docs/i.md')], grouping: dir, repos: one });
    expect(show(t)).toEqual(['dir:app [5]', '  dir:docs [1]', '    file:i.md', '  dir:src [3]', '    dir:z/x [1]', '      file:1.ts', '    file:a2.ts', '    file:a10.ts', '  file:README.md']);
  });
  it('groups by repository and absorbs the root directory', () => {
    const t = buildChangesTree({ items: [f('src/a.ts', 'added', R2), f('x.ts'), f('b.ts', 'added', R2)], grouping: dir, repos: two });
    expect(show(t)).toEqual(['repo:app [1]', '  file:x.ts', 'repo:lib [2]', '  dir:src [1]', '    file:a.ts', '  file:b.ts']);
    expect(buildChangesTree({ items: [f('x.ts')], grouping: flat, repos: one })[0].type).toBe('file');
  });
  it('lists flat files with their parent path', () => {
    expect(show(buildChangesTree({ items: [f('src/b.ts'), f('a.ts'), f('lib/b.ts')], grouping: flat, repos: one }))).toEqual(['file:a.ts (app)', 'file:b.ts (lib)', 'file:b.ts (src)']);
    expect(show(buildChangesTree({ items: [f('src/b.ts')], grouping: { directory: false, repository: false }, repos: two }))).toEqual(['file:b.ts (app/src)']);
    expect(show(buildChangesTree({ items: [f('src/b.ts'), f('a.ts')], grouping: flat, repos: two }))).toEqual(['repo:app [2]', '  file:a.ts', '  file:b.ts (src)']);
  });
  it('orders groups by weight and truncates huge ones', () => {
    const many = Array.from({ length: 1001 }, (_, i) => f(`n${i}`, 'unversioned'));
    const groups: ChangesGroup[] = [
      { id: 'i', kind: 'ignored', title: 'Ignored Files', items: [f('out/', 'ignored')] },
      { id: 'u', kind: 'unversioned', title: 'Unversioned Files', items: many, total: 5000 },
      { id: 'b', kind: 'changelist', title: 'b', items: [] },
      { id: 'a10', kind: 'changelist', title: 'a10', items: [f('q')] },
      { id: 'a2', kind: 'changelist', title: 'a2', items: [] },
      { id: 'd', kind: 'activeChangelist', title: 'Changes', items: [f('q')] },
      { id: 'c', kind: 'conflicts', title: 'Merge Conflicts', items: [f('c', 'conflict')] },
    ];
    const t = buildChangesTree({ groups, grouping: flat, repos: one });
    expect(t.map((n) => n.label)).toEqual(['Merge Conflicts', 'Changes', 'a2', 'a10', 'b', 'Unversioned Files', 'Ignored Files']);
    expect(t[5]).toMatchObject({ fileCount: 5000, children: undefined, checkable: false });
    expect(t[6]).toMatchObject({ fileCount: 0, dirCount: 1, checkable: false });
    expect(t[0].checkable).toBe(false);
    expect(t[1].children![0].id).not.toBe(t[3].children![0].id);
  });
  it('gives duplicate files distinct ids and keeps ids across grouping modes', () => {
    const items = [f('a/x', 'deleted'), f('a/x', 'added')];
    const t = buildChangesTree({ items, grouping: flat, repos: one });
    expect(new Set(t.map((n) => n.id)).size).toBe(2);
    expect(buildChangesTree({ items, grouping: dir, repos: one })[0].children!.map((n) => n.id)).toEqual(t.map((n) => n.id));
  });
  it('builds 50k files quickly', () => {
    const items = Array.from({ length: 50000 }, (_, i) => f(`m${i % 50}/p${i % 700}/F${i}.java`));
    const t0 = performance.now();
    expect(buildChangesTree({ items, grouping: dir, repos: one })[0].fileCount).toBe(50000);
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});

describe('paths', () => {
  it('compares hierarchically', () => {
    expect(['b.ts', 'a/z', 'a/b/c', 'a.ts', 'a'].sort(comparePaths)).toEqual(['a', 'a/b/c', 'a/z', 'a.ts', 'b.ts']);
  });
  it('describes origins', () => {
    expect(originOf(f('src/new.ts', 'renamed', R, { oldPath: 'src/old.ts' }))).toEqual({ kind: 'renamed', from: 'old.ts' });
    expect(originOf(f('src/ui/a.ts', 'renamed', R, { oldPath: 'src/core/a.ts' }))).toEqual({ kind: 'moved', from: '../core' });
    expect(originOf(f('b.ts', 'renamed', R, { oldPath: 'src/a.ts' }))).toEqual({ kind: 'moved', from: 'src/a.ts' });
    expect(originOf(f('src/a.ts', 'renamed', R, { oldPath: 'a.ts' }))).toEqual({ kind: 'moved', from: '..' });
    expect(originOf(f('a'))).toBeNull();
    expect(relativePath('a/b', 'a/b')).toBe('.');
  });
});

describe('inclusion', () => {
  const items = [f('a/1'), f('a/2'), f('b/3')];
  const roots = buildChangesTree({ items, grouping: dir, repos: one });
  const all = new Set(items.map(itemKey));
  it('aggregates three states', () => {
    const app = roots[0];
    const s = nodeStates({ included: new Set([itemKey(items[0]), itemKey(items[1])]) });
    expect([s(app), s(app.children![0]), s(app.children![1])]).toEqual(['mixed', 'on', 'off']);
    const partial = nodeStates({ included: all, partial: new Set([itemKey(items[2])]) });
    expect([partial(app), partial(app.children![1])]).toEqual(['mixed', 'mixed']);
    expect(nodeStates({ included: all })(app)).toBe('on');
  });
  it('includes everything if anything is missing, otherwise excludes', () => {
    const r = toggleInclusion(roots, { included: new Set([itemKey(items[0])]) })!;
    expect(r.include).toBe(true);
    expect(r.included).toEqual(all);
    expect(toggleInclusion(roots[0].children!.slice(0, 1), { included: all })!.included).toEqual(new Set([itemKey(items[2])]));
    expect(toggleInclusion(roots, { included: all, partial: new Set([itemKey(items[0])]) })!.include).toBe(true);
  });
  it('ignores groups that cannot be included', () => {
    const t = buildChangesTree({ groups: [{ id: 'c', kind: 'conflicts', title: '', items: [f('x', 'conflict')] }], grouping: dir, repos: one });
    expect(toggleInclusion(t, { included: new Set() })).toBeNull();
  });
});

describe('controller', () => {
  const items = [f('a/1'), f('a/2'), f('b/3')];
  const make = () => {
    const c = new ChangesTreeController();
    c.setRoots(buildChangesTree({ groups: [{ id: 'x', kind: 'activeChangelist', title: 'Changes', items }], grouping: dir, repos: one }));
    return c;
  };
  it('expands selected branches to files without duplicates', () => {
    const c = make();
    const a = c.roots[0].children![0].children![0];
    c.state.select([a.id, a.children![0].id]);
    expect(c.selectedItems()).toEqual([items[0], items[1]]);
    const before = c.selectedItems();
    c.state.setExpanded([a.id], false);
    expect(c.selectedItems()).toBe(before);
    c.state.select([groupNodeId('x')]);
    expect(c.selectedGroups()[0].id).toBe('x');
    expect(c.selectedItems()).toHaveLength(3);
  });
  it('walks neighbouring files and builds diff chains', () => {
    const c = make();
    expect(c.neighbor(1)).toBe(items[0]);
    c.selectItem(items[1]);
    expect(c.selectedItems()).toEqual([items[1]]);
    expect(c.diffChain()).toEqual({ items, index: 1 });
    expect(c.selectNeighbor(1)).toBe(items[2]);
    expect(c.neighbor(1)).toBeNull();
    expect(c.selectNeighbor(-1)).toBe(items[1]);
    expect(diffChain(c.roots, [items[2], items[0]])).toEqual({ items: [items[2], items[0]], index: 0 });
    expect(itemsUnder(c.roots)).toEqual(items);
  });
  it('resets to the first included file and folds excluded branches', () => {
    const c = make();
    c.reset({ included: new Set([itemKey(items[2])]) });
    const [a, b] = c.roots[0].children![0].children!;
    expect(c.state.isExpanded(a, true)).toBe(false);
    expect(c.state.isExpanded(b, true)).toBe(true);
    expect(c.selectedItems()).toEqual([items[2]]);
  });
});
