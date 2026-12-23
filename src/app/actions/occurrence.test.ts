import { describe, expect, it } from 'vitest';
import { FoldModel } from '@/ui/editor';
import { ChangesTreeController, buildChangesTree } from '@/ui/changes';
import type { ChangeItem } from '@/ui/changes';
import { pathTo } from '@/ui/tree/treeModel';
import { goOccurrence, occurrence } from './occurrence';

const file = (path: string) => ({ root: '/r', path, status: 'modified' }) as ChangeItem;

describe('下一处、上一处', () => {
  const tree = new ChangesTreeController();
  tree.setRoots(buildChangesTree({ items: ['a/1', 'a/2', 'b/3'].map(file), grouping: { directory: true, repository: false }, repos: [] }));
  const dir = (label: string) => pathTo(tree.roots, (n) => n.type === 'dir' && n.label === label)!.slice(-1)[0].id;
  it('逐个文件移动，到头停住', () => {
    tree.state.select([]);
    const seen = [1, 1, 1, 1, -1].map((d) => (goOccurrence(tree, d as 1), tree.selectedItems()[0].path));
    expect(seen).toEqual(['a/1', 'a/2', 'b/3', 'b/3', 'a/2']);
  });
  it('选中目录时进入目录内的第一个文件，向上则越过它', () => {
    tree.state.select([dir('b')]);
    expect(occurrence(tree, 1)?.path).toBe('b/3');
    expect(occurrence(tree, -1)?.path).toBe('a/2');
  });
});

describe('全部折叠与展开', () => {
  it('有选区时只影响相交的块', () => {
    const m = new FoldModel();
    const block = (id: string, a: number, b: number) => ({ blocks: [{ id, ranges: [[a, b]] as [number, number][], expanded: true }] });
    m.setGroups([block('x', 0, 10), block('y', 20, 30)], true);
    m.setAll(false, { side: 0, lines: [5, 6] });
    expect(m.visible().map((b) => b.id)).toEqual(['x']);
    m.setAll(false);
    expect(m.visible()).toHaveLength(2);
    m.setAll(true);
    expect(m.visible()).toHaveLength(0);
  });
});
