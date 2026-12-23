import { describe, expect, it } from 'vitest';
import * as m from './todoModel';

const orig = (h: string) => `msg ${h}`;
const start = (s: string): m.Todo => [...s].map((hash) => ({ hash, action: 'pick' as const }));
/** 紧凑记法：子项写作 (x)，动作写作 前缀。 */
const show = (t: m.Todo) => t.map((r) => (r.root ? `(${r.hash})` : ({ pick: '', edit: 'e:', reword: 'r:', drop: 'd:' })[r.action] + r.hash)).join(' ');
const group = () => m.unite(start('abcde'), [1, 2, 3]).todo;

describe('todoModel', () => {
  it('多选合并：以最上面一个为根', () => {
    const u = m.unite(start('abcde'), [1, 3]);
    expect(show(u.todo)).toBe('a b (d) c e');
    expect(u.root).toBe(1);
    expect(u.added).toEqual(['d']);
  });
  it('单选并入上方最近保留的提交，跳过丢弃项与子项', () => {
    const t = m.drop(start('abc'), [1]);
    expect(show(m.unite(t, [2]).todo)).toBe('a (c) d:b');
    expect(m.canUnite(start('abc'), [0])).toBe(false);
    expect(m.canUnite(m.drop(start('ab'), [0]), [1])).toBe(false);
    expect(show(m.unite(group(), [4]).todo)).toBe('a b (c) (d) (e)');
  });
  it('已在同一组时不可再合并', () => {
    expect(m.canUnite(group(), [1, 2])).toBe(false);
    expect(m.canUnite(group(), [2])).toBe(false);
    expect(m.canUnite(group(), [0, 1])).toBe(true);
  });
  it('并入另一组时整组展开', () => {
    expect(show(m.unite(group(), [0, 1]).todo)).toBe('a (b) (c) (d) e');
  });
  it('丢弃的根参与合并时恢复', () => {
    expect(show(m.unite(m.drop(start('ab'), [0]), [0, 1]).todo)).toBe('a (b)');
  });
  it('子项 pick/edit/drop 先离组，空组变回普通行', () => {
    expect(show(m.pick(group(), [2]))).toBe('a b (d) c e');
    expect(show(m.edit(group(), [2, 3]))).toBe('a b e:c e:d e');
    expect(show(m.drop(group(), [2]))).toBe('a b (d) d:c e');
  });
  it('丢弃组根等于丢弃整组', () => {
    expect(show(m.drop(group(), [1]))).toBe('a d:b d:c d:d e');
  });
  it('改回原文恢复 pick；子项不能改写', () => {
    const t = m.reword(start('ab'), 0, 'new', orig('a'));
    expect(show(t)).toBe('r:a b');
    expect(show(m.reword(t, 0, orig('a'), orig('a')))).toBe('a b');
    expect(m.canReword(group(), [2])).toBe(false);
    expect(m.canReword(group(), [0, 1])).toBe(false);
  });
  it('移动组根带走整组', () => {
    expect(show(m.moveRows(group(), [1], 1)!)).toBe('a e b (c) (d)');
    expect(show(m.moveRows(group(), [1, 2, 3], -1)!)).toBe('b (c) (d) a e');
    expect(m.moveRows(group(), [1, 4], 1)).toBeNull();
  });
  it('移进组内成为子项，移出组恢复 pick', () => {
    expect(show(m.moveRows(group(), [4], -1)!)).toBe('a b (c) (e) (d)');
    expect(show(m.moveRows(group(), [0], 1)!)).toBe('b (a) (c) (d) e');
    expect(show(m.moveRows(group(), [2], 1)!)).toBe('a b (d) (c) e');
    expect(show(m.moveRows(group(), [2], -1)!)).toBe('a c b (d) e');
    expect(show(m.moveRows(group(), [3], 1)!)).toBe('a b (c) e d');
  });
  it('多选整体移动与拖动', () => {
    expect(show(m.moveRows(start('abcd'), [0, 1], 1)!)).toBe('c a b d');
    expect(m.moveRows(start('abcd'), [0, 2], -1)).toBeNull();
    expect(show(m.dropRows(start('abcde'), [0, 2], 5))).toBe('b d e a c');
    expect(show(m.dropRows(start('abcde'), [3, 4], 0))).toBe('d e a b c');
    expect(show(m.dropRows(start('abcde'), [1], 1))).toBe('a b c d e');
    expect(show(m.dropRows(group(), [1], 0))).toBe('b (c) (d) a e');
    expect(show(m.dropRows(group(), [1], 5))).toBe('a e b (c) (d)');
    expect(show(m.dropRows(group(), [0], 3))).toBe('b (c) (a) (d) e');
  });
  it('读入 autosquash 条目：预合并消息，drop 挪到末尾', () => {
    const msgs: Record<string, string> = { a: 'A', b: 'fixup! A\n\nignored', c: 'squash! A\n\nmore', d: 'amend! A\n\nA2' };
    const t = m.fromEntries(
      [{ action: 'pick', hash: 'a' }, { action: 'fixup', hash: 'b' }, { action: 'squash', hash: 'c' }, { action: 'drop', hash: 'x' }, { action: 'pick', hash: 'y' }],
      (h) => msgs[h] ?? h,
    );
    expect(show(t)).toBe('r:a (b) (c) y d:x');
    expect(t[0].message).toBe('A\n\n\nmore');
    expect(m.fromEntries([{ action: 'pick', hash: 'a' }, { action: 'fixup', hash: 'd', message: 'A2' }], (h) => msgs[h])[0].message).toBe('A2');
  });
  it('导出：squash 组写成根 reword + fixup', () => {
    const u = m.unite(start('ab'), [0, 1]);
    expect(m.toEntries(m.reword(u.todo, u.root, 'both', orig('a')))).toEqual([{ action: 'reword', hash: 'a', message: 'both' }, { action: 'fixup', hash: 'b' }]);
  });
  it('撤销栈最多 10 个状态', () => {
    let h = m.startHistory(start('ab'));
    for (let i = 0; i < 12; i++) h = m.push(h, m.reword(m.current(h), 0, `m${i}`, orig('a')));
    expect(h.states.length).toBe(10);
    for (let i = 0; i < 20; i++) h = m.undo(h);
    expect(m.current(h)[0].message).toBe('m2');
    h = m.push(m.redo(h), start('ab'));
    expect(h.states.length).toBe(3);
    expect(m.push(h, start('ab'))).toBe(h);
  });
});
