import { describe, expect, it } from 'vitest';
import { compactChains, countNodes, flatten, pathTo, type TreeNodeLike } from './treeModel';
import { TreeState } from './treeState';

interface N extends TreeNodeLike<N> {
  id: string;
  children?: N[];
}
const n = (id: string, ...children: N[]): N => (children.length ? { id, children } : { id });
const tree = [n('a', n('b', n('c'), n('d')), n('e')), n('f')];

describe('tree model', () => {
  it('flattens expanded nodes with parent rows', () => {
    const rows = flatten(tree, (x) => x.id === 'a');
    expect(rows.map((r) => [r.node.id, r.depth, r.parent, r.expanded, r.hasChildren])).toEqual([
      ['a', 0, -1, true, true], ['b', 1, 0, false, true], ['e', 1, 0, false, false], ['f', 0, -1, false, false],
    ]);
  });
  it('counts and finds', () => {
    expect(countNodes(tree)).toBe(6);
    expect(countNodes(tree, 2)).toBeGreaterThan(2);
    expect(pathTo(tree, (x) => x.id === 'd')!.map((x) => x.id)).toEqual(['a', 'b', 'd']);
    expect(pathTo(tree, (x) => x.id === 'z')).toBeNull();
  });
  it('compacts chains', () => {
    const t = compactChains([n('a', n('b', n('c', n('1'), n('2'))))], (p, c) => ({ ...c, id: `${p.id}/${c.id}` }));
    expect(t[0].id).toBe('a/b/c');
    expect(t[0].children).toHaveLength(2);
  });
  it('remembers expansion through rebuilt and merged nodes', () => {
    const s = new TreeState({ collapsed: ['src'] });
    expect(s.isExpanded({ id: 'src/a', aliases: ['src'] }, true)).toBe(false);
    expect(s.isExpanded({ id: 'other' }, true)).toBe(true);
    s.setExpanded(['src/a'], true);
    expect(s.isExpanded({ id: 'src/a', aliases: ['src'] }, false)).toBe(true);
    expect(s.toJSON()).toEqual({ expanded: ['src/a'], collapsed: ['src'] });
  });
});
