import { EditorState, Text } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { describe, expect, it, vi } from 'vitest';
import { minimalChange, replaceLinesChange } from './edits';
import { FoldModel, computeFoldGroups } from './foldModel';
import { parseLineColumn } from './gotoLine';
import { marksExtension, setInlineMarks } from './marks';
import { adjacentStatus, currentWork, lineStatusField, lineStatusType, rollbackStatuses, setLineStatus, statusesInSelection } from './lineStatus';
import type { LineRange } from './types';

// jsdom 不做布局，编辑器在动画帧里测量时会调用它。
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;

// jsdom 没有布局；机器繁忙时编辑器会来得及执行测量并抛错。
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;

const apply = (text: string, range: LineRange, lines: string[]) => {
  const s = EditorState.create({ doc: text });
  const c = replaceLinesChange(s.doc, range, lines);
  return c ? s.update({ changes: c }).newDoc.toString() : text;
};

describe('按行编辑', () => {
  it('插入、替换、删除', () => {
    expect(apply('a\nb\nc', [1, 1], ['x', 'y'])).toBe('a\nx\ny\nb\nc');
    expect(apply('a\nb\nc', [3, 3], ['x'])).toBe('a\nb\nc\nx');
    expect(apply('a\nb\nc', [1, 2], ['x', 'y'])).toBe('a\nx\ny\nc');
    expect(apply('a\nb\nc', [1, 3], [])).toBe('a');
    expect(apply('a\nb\nc', [0, 1], [])).toBe('b\nc');
    expect(apply('a', [0, 1], [])).toBe('');
    expect(apply('a', [0, 0], [])).toBe('a');
  });
  it('最小替换区间', () => {
    expect(minimalChange('abc', 'abc')).toBeNull();
    for (const [a, b] of [['hello world', 'hello brave world'], ['aaa', 'aaaa'], ['x😀y', 'x😁y'], ['', 'q'], ['abab', 'ab']]) {
      const c = minimalChange(a, b)!;
      expect(a.slice(0, c.from) + c.insert + a.slice(c.to)).toBe(b);
    }
    expect(minimalChange('x😀y', 'x😁y')).toEqual({ from: 1, to: 3, insert: '😁' });
  });
});

describe('折叠模型', () => {
  const changes: LineRange[][] = [[[50, 51], [50, 55]], [[100, 100], [104, 105]]];
  it('保留上下文行，外到内三层', () => {
    expect(computeFoldGroups(changes, [200, 205], -1)).toEqual([]);
    const g = computeFoldGroups(changes, [200, 205], 4);
    expect(g).toHaveLength(3);
    expect(g[0].blocks.map((b) => b.ranges[0])).toEqual([[0, 46], [0, 42], [0, 34]]);
    expect(g[1].blocks[0].ranges).toEqual([[55, 96], [59, 100]]);
    expect(g[2].blocks[0].ranges).toEqual([[104, 200], [109, 205]]);
  });
  it('逐层展开、整体展开、跳转展开与通知', () => {
    const m = new FoldModel();
    m.setGroups(computeFoldGroups(changes, [200, 205], 4), false);
    const cb = vi.fn();
    m.subscribe(cb);
    m.expand(m.visible()[0].id);
    expect(cb).toHaveBeenCalledWith('folds');
    expect(m.visible()[0].ranges[0]).toEqual([0, 42]);
    m.setAll(true);
    expect(m.visible()).toEqual([]);
    m.setAll(false);
    expect(m.allCollapsed()).toBe(true);
    m.revealLine(0, 20);
    expect(m.visible().some((b) => b.ranges[0]![0] <= 20 && 20 < b.ranges[0]![1])).toBe(false);
    expect(m.visible()).toHaveLength(2);
  });
  it('重新计算差异后沿用展开状态', () => {
    const m = new FoldModel();
    m.setGroups(computeFoldGroups(changes, [200, 205], 4), false);
    m.revealLine(0, 20);
    m.setGroups(computeFoldGroups(changes, [200, 205], 4), false);
    expect(m.visible()).toHaveLength(2);
  });
});

it('解析 行:列', () => {
  expect(parseLineColumn('12')).toEqual({ line: 12, column: 1 });
  expect(parseLineColumn('12:5')).toEqual({ line: 12, column: 5 });
  expect(parseLineColumn(':5')).toEqual({ line: 0, column: 5 });
  expect(parseLineColumn('abc')).toBeNull();
  expect(parseLineColumn('')).toBeNull();
});

describe('行状态', () => {
  const base = 'a\nb\nc\nd\ne\nf';
  // b 改为 B1/B2，d 删除，f 前新增 n。
  const work = 'a\nB1\nB2\nc\ne\nn\nf';
  const ranges = [
    { work: [1, 3] as LineRange, base: [1, 2] as LineRange },
    { work: [4, 4] as LineRange, base: [3, 4] as LineRange },
    { work: [5, 6] as LineRange, base: [5, 5] as LineRange },
  ];
  const make = () => {
    const view = new EditorView({ state: EditorState.create({ doc: work, extensions: [lineStatusField] }) });
    view.dispatch({ effects: setLineStatus.of(ranges) });
    return view;
  };
  const works = (v: EditorView) => v.state.field(lineStatusField).map((t) => currentWork(v.state.doc, t));

  it('类型与导航', () => {
    expect(ranges.map(lineStatusType)).toEqual(['modified', 'deleted', 'added']);
    const v = make();
    const list = v.state.field(lineStatusField);
    expect(adjacentStatus(v.state.doc, list, 0, 1)).toBe(0);
    expect(adjacentStatus(v.state.doc, list, 1, 1)).toBe(1);
    expect(adjacentStatus(v.state.doc, list, 6, 1)).toBe(-1);
    expect(adjacentStatus(v.state.doc, list, 6, -1)).toBe(2);
    expect(adjacentStatus(v.state.doc, list, 1, -1)).toBe(-1);
  });
  it('随编辑移动', () => {
    const v = make();
    v.dispatch({ changes: { from: 0, insert: 'x\ny\n' } });
    expect(works(v)).toEqual([[3, 5], [6, 6], [7, 8]]);
  });
  it('按选区取改动', () => {
    const v = make();
    v.dispatch({ selection: { anchor: v.state.doc.line(2).from, head: v.state.doc.line(4).to } });
    expect(statusesInSelection(v.state)).toEqual([0, 1]);
  });
  it('回滚单块后其余标记位置正确', () => {
    const v = make();
    rollbackStatuses(v, [0], base);
    expect(v.state.doc.toString()).toBe('a\nb\nc\ne\nn\nf');
    expect(works(v)).toEqual([[3, 3], [4, 5]]);
  });
  it('全部回滚得到基准', () => {
    const v = make();
    rollbackStatuses(v, [0, 1, 2], base);
    expect(v.state.doc.toString()).toBe(base);
    expect(v.state.field(lineStatusField)).toEqual([]);
  });
  it('文件尾删除可回滚', () => {
    const v = new EditorView({ state: EditorState.create({ doc: Text.of(['a']), extensions: [lineStatusField] }) });
    v.dispatch({ effects: setLineStatus.of([{ work: [1, 1], base: [1, 3] }]) });
    rollbackStatuses(v, [0], 'a\nb\nc');
    expect(v.state.doc.toString()).toBe('a\nb\nc');
  });
});

it('行内标记的偏移无效时忽略，不让编辑器崩溃', () => {
  const s = EditorState.create({ doc: 'abc', extensions: marksExtension });
  const marks = [{ from: NaN, to: 2, type: 'added' }, { from: 3, to: 1, type: 'added' }, { from: 1, to: 99, type: 'added' }] as const;
  expect(() => s.update({ effects: setInlineMarks.of({ source: 'main', marks }) }).state).not.toThrow();
});
