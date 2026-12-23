import type { LineRange, MergeChunk } from '@/api/contract';
import { history, redo, undo } from '@codemirror/commands';
import { EditorState, type Transaction } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { type ApplySide, type MergeEdit, type MergeTextSet, type Side, canAuto, countUnresolved, isResolved, mergeCommand, mergeExtension, mergeField, setModel, toDefs, toLines } from './model';

type C = [type: MergeChunk['type'], left: LineRange, base: LineRange, right: LineRange, changed?: 'l' | 'r' | 'lr', resolvable?: boolean];

/** 不建视图，直接在 EditorState 上执行，便于核对撤销历史。 */
class Fixture {
  state: EditorState;
  texts: MergeTextSet;
  constructor(left: string, base: string, right: string, chunks: C[]) {
    this.texts = { left: toLines(left), base: toLines(base), right: toLines(right) };
    this.state = EditorState.create({ doc: base, extensions: [EditorState.lineSeparator.of('\n'), history(), mergeExtension] });
    const defs = toDefs(chunks.map(([type, l, b, r, ch = 'lr', resolvable = false]) => ({ type, left: l, base: b, right: r, leftChanged: ch.includes('l'), rightChanged: ch.includes('r'), resolvable, inner: null })));
    this.state = this.state.update({ effects: setModel.of({ defs, states: defs.map((d) => ({ start: d.base[0], end: d.base[1], left: false, right: false, oneside: false })) }) }).state;
  }
  run(f: (e: MergeEdit) => void) {
    const spec = mergeCommand(this.state, this.texts, f);
    if (spec) this.state = this.state.update(spec).state;
    return this;
  }
  accept(i: number, side: Side, whole = false) {
    return this.run((e) => e.accept(i, side, whole));
  }
  type(from: number, to: number, insert: string) {
    this.state = this.state.update({ changes: { from, to, insert }, userEvent: 'input.type' }).state;
    return this;
  }
  private history(cmd: typeof undo) {
    cmd({ state: this.state, dispatch: (t: Transaction) => void (this.state = t.state) });
    return this;
  }
  undo = () => this.history(undo);
  redo = () => this.history(redo);
  get text() {
    return this.state.doc.toString();
  }
  get states() {
    return this.state.field(mergeField).states;
  }
  auto(i: number, side: ApplySide) {
    const { defs, states } = this.state.field(mergeField);
    return canAuto(this.state.doc, defs[i], states[i], side, this.texts.base);
  }
  range(i: number) {
    return [this.states[i].start, this.states[i].end];
  }
}

const xyz = () => new Fixture('a\nz\nb', 'a\nx\nb', 'a\ny\nb', [['conflict', [1, 2], [1, 2], [1, 2]]]);

describe('冲突的状态机', () => {
  it('先右后左：替换再追加', () => {
    const f = xyz().accept(0, 'right');
    expect(f.text).toBe('a\ny\nb');
    expect(f.states[0]).toMatchObject({ left: false, right: true, oneside: true });
    f.accept(0, 'left');
    expect(f.text).toBe('a\ny\nz\nb');
    expect(isResolved(f.states[0])).toBe(true);
    expect(f.range(0)).toEqual([1, 3]);
  });
  it('先左后右', () => expect(xyz().accept(0, 'left').accept(0, 'right').text).toBe('a\nz\ny\nb'));
  it('文件只有一行时追加', () => expect(new Fixture('z', 'x', 'y', [['conflict', [0, 1], [0, 1], [0, 1]]]).accept(0, 'right').accept(0, 'left').text).toBe('y\nz'));
  it('按住 Ctrl 一次解决', () => {
    const f = xyz().accept(0, 'right', true);
    expect(f.text).toBe('a\ny\nb');
    expect(isResolved(f.states[0])).toBe(true);
  });
  it('重复接受同一侧不起作用', () => expect(xyz().accept(0, 'left').accept(0, 'left').text).toBe('a\nz\nb'));
  it('先忽略再接受为替换', () => {
    const f = xyz().run((e) => e.ignore(0, 'left', false));
    expect(f.text).toBe('a\nx\nb');
    expect(f.states[0]).toMatchObject({ left: true, right: false, oneside: false });
    f.accept(0, 'right');
    expect(f.text).toBe('a\ny\nb');
    expect(isResolved(f.states[0])).toBe(true);
  });
  it('接受后忽略另一侧', () => {
    const f = xyz().accept(0, 'left').run((e) => e.ignore(0, 'right', false));
    expect(f.text).toBe('a\nz\nb');
    expect(isResolved(f.states[0])).toBe(true);
  });
  it('忽略整个冲突保留 base', () => {
    const f = xyz().run((e) => e.ignore(0, 'left', true));
    expect(f.text).toBe('a\nx\nb');
    expect(isResolved(f.states[0])).toBe(true);
  });
  it('对侧为空时接受即解决', () => {
    const f = new Fixture('X\nz', 'X\ny', 'X', [['conflict', [1, 2], [1, 2], [1, 1]]]).accept(0, 'left');
    expect(f.text).toBe('X\nz');
    expect(isResolved(f.states[0])).toBe(true);
  });
  it('接受空的一侧删除内容，再追加另一侧', () => {
    const f = new Fixture('X\nz\nY', 'X\ny\nY', 'X\nY', [['conflict', [1, 2], [1, 2], [1, 1]]]).accept(0, 'right');
    expect(f.text).toBe('X\nY');
    f.accept(0, 'left');
    expect(f.text).toBe('X\nz\nY');
    expect(f.range(0)).toEqual([1, 2]);
  });
});

describe('普通变更', () => {
  it('两侧各一处', () => {
    const f = new Fixture('a\nIns1\nb\nccc', 'a\nb\nccc', 'a\nb\ndddd', [
      ['inserted', [1, 2], [1, 1], [1, 1], 'l'],
      ['modified', [3, 4], [2, 3], [2, 3], 'r'],
    ]);
    f.run((e) => {
      e.accept(0, 'left', false);
      e.accept(1, 'right', false);
    });
    expect(f.text).toBe('a\nIns1\nb\ndddd');
    expect(f.range(1)).toEqual([3, 4]);
    expect(countUnresolved(f.state.field(mergeField).defs, f.states)).toEqual({ changes: 0, conflicts: 0 });
  });
  it('接受没有改动的一侧只标记', () => {
    const f = new Fixture('a', 'a', 'b', [['modified', [0, 1], [0, 1], [0, 1], 'r']]).accept(0, 'left');
    expect(f.text).toBe('a');
    expect(isResolved(f.states[0])).toBe(true);
  });
  it('相接的变更互不覆盖', () => {
    const f = new Fixture('a\nL\nb', 'a\nx\nb', 'a\nx\nR\nb', [
      ['modified', [1, 2], [1, 2], [1, 2], 'l'],
      ['inserted', [2, 2], [2, 2], [2, 3], 'r'],
    ]);
    f.accept(1, 'right');
    expect(f.range(0)).toEqual([1, 2]);
    f.accept(0, 'left');
    expect(f.text).toBe('a\nL\nR\nb');
    expect(f.range(1)).toEqual([2, 3]);
  });
  it('同一位置前后两处空区间', () => {
    const f = new Fixture('a\n1\nb', 'a\nb', 'a\n2\nb', [
      ['inserted', [1, 2], [1, 1], [1, 1], 'l'],
      ['inserted', [2, 2], [1, 1], [1, 2], 'r'],
    ]).accept(1, 'right');
    expect([f.range(0), f.range(1)]).toEqual([[1, 1], [1, 2]]);
    expect(f.accept(0, 'left').text).toBe('a\n1\n2\nb');
    expect([f.range(0), f.range(1)]).toEqual([[1, 2], [2, 3]]);
  });
  it('文件末尾新增', () => expect(new Fixture('a\nb', 'a', 'a', [['inserted', [1, 2], [1, 1], [1, 1], 'l']]).accept(0, 'left').text).toBe('a\nb'));
});

describe('手工编辑', () => {
  it('删空待删除的内容后自动标记', () => {
    const f = new Fixture('X\n1\n2\nY', 'X\n1\nIns\n2\nY', 'X\n1\n2\nY', [['deleted', [1, 3], [1, 4], [1, 3]]]);
    f.type(2, 10, '');
    expect(f.text).toBe('X\nY');
    expect(isResolved(f.states[0])).toBe(true);
    f.undo();
    expect(isResolved(f.states[0])).toBe(false);
    expect(f.range(0)).toEqual([1, 4]);
  });
  it('手改后不再参与自动应用，改回后恢复', () => {
    const f = new Fixture('y z', 'x y z', 'x y', [['conflict', [0, 1], [0, 1], [0, 1], 'lr', true]]);
    expect(f.auto(0, 'base')).toBe(true);
    expect(f.auto(0, 'left')).toBe(false);
    f.type(0, 0, '!');
    expect(f.auto(0, 'base')).toBe(false);
    f.type(0, 1, '');
    expect(f.auto(0, 'base')).toBe(true);
    f.run((e) => e.applyResolved(0, ['y']));
    expect(f.text).toBe('y');
    expect(isResolved(f.states[0])).toBe(true);
  });
  it('区间随编辑伸缩', () => {
    const f = xyz();
    f.type(0, 0, 'new\nline\n');
    expect(f.range(0)).toEqual([3, 4]);
    f.type(f.text.indexOf('x') + 1, f.text.indexOf('x') + 1, '\nmore');
    expect(f.range(0)).toEqual([3, 5]);
    expect(isResolved(f.states[0])).toBe(false);
  });
});

describe('撤销与重做', () => {
  it('文本、标记与区间一起恢复', () => {
    const f = xyz();
    const start = f.states;
    f.accept(0, 'right').accept(0, 'left');
    f.undo();
    expect(f.text).toBe('a\ny\nb');
    expect(f.states[0]).toEqual({ start: 1, end: 2, left: false, right: true, oneside: true });
    f.undo();
    expect(f.text).toBe('a\nx\nb');
    expect(f.states).toEqual(start);
    f.redo().redo();
    expect(f.text).toBe('a\ny\nz\nb');
    expect(f.states[0]).toEqual({ start: 1, end: 3, left: true, right: true, oneside: true });
  });
  it('只改标记的忽略也能撤销', () => {
    const f = xyz().run((e) => e.ignore(0, 'left', false));
    f.undo();
    expect(f.states[0].left).toBe(false);
    f.redo();
    expect(f.states[0].left).toBe(true);
  });
  it('连续输入合成一步后回到最初状态', () => {
    const f = xyz();
    const start = f.states;
    let at = f.text.indexOf('x') + 1;
    for (const c of '\n1\n2') f.type(at, at++, c);
    expect(f.range(0)).toEqual([1, 4]);
    f.undo();
    expect(f.text).toBe('a\nx\nb');
    expect(f.states).toEqual(start);
    f.redo();
    expect(f.range(0)).toEqual([1, 4]);
  });
  it('重置回 base', () => {
    const f = xyz().accept(0, 'left').run((e) => e.reset(0));
    expect(f.text).toBe('a\nx\nb');
    expect(f.states[0]).toEqual({ start: 1, end: 2, left: false, right: false, oneside: false });
  });
});
