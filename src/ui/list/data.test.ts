import { describe, expect, it, vi } from 'vitest';
import { columnWidth, moveColumn, orderColumns, resizeTarget, setColumnVisible, visibleColumns, type ColumnSpec } from './columns';
import { AsyncRowSource } from './rowSource';
import { makeScale, maxVirtual, toPhysical, toVirtual, visibleWindow } from './scrollScale';

const tick = () => new Promise((r) => setTimeout(r));

describe('AsyncRowSource', () => {
  const make = (load = vi.fn(async (from: number, count: number, v: number) => Array.from({ length: count }, (_, i) => `${v}:${from + i}`)), extra = {}) => {
    const s = new AsyncRowSource<string>({ load, pageSize: 10, ...extra });
    return { s, load };
  };
  it('loads visible pages plus neighbours', async () => {
    const { s, load } = make();
    s.setView(1, 95);
    s.ensure(20, 25);
    expect(s.get(20)).toBeUndefined();
    await tick();
    expect(s.get(20)).toBe('1:20');
    expect(load.mock.calls.map((c) => c[0]).sort((a, b) => a - b)).toEqual([0, 10, 20, 30]);
    s.ensure(88, 95);
    await tick();
    expect(s.get(94)).toBe('1:94');
    expect(load).toHaveBeenCalledWith(90, 5, 1);
  });
  it('drops queued pages when the window moves on', async () => {
    const { s, load } = make(undefined, { maxParallel: 1 });
    s.setView(1, 1000);
    s.ensure(100, 150);
    s.ensure(500, 505);
    await tick();
    const pages = load.mock.calls.map((c) => c[0]);
    expect(pages).not.toContain(120);
    expect(s.get(500)).toBe('1:500');
  });
  it('keeps stale rows until the new view arrives and ignores late results', async () => {
    const resolvers: (() => void)[] = [];
    const { s } = make(vi.fn((from: number, count: number, v: number) => new Promise<string[]>((r) => resolvers.push(() => r(Array.from({ length: count }, (_, i) => `${v}:${from + i}`))))));
    s.setView(1, 10);
    resolvers[0]();
    await tick();
    s.setView(2, 10);
    expect(s.get(0)).toBe('1:0');
    expect(s.isFresh(0)).toBe(false);
    s.setView(3, 10);
    resolvers[1]();
    await tick();
    expect(s.get(0)).toBe('1:0');
    resolvers[2]();
    await tick();
    expect(s.get(0)).toBe('3:0');
    s.setView(4, 10, false);
    expect(s.get(0)).toBeUndefined();
  });
  it('evicts far pages and does not retry failures in a loop', async () => {
    const { s } = make(undefined, { maxPages: 3 });
    s.setView(1, 1000);
    s.ensure(0, 5);
    await tick();
    s.ensure(900, 905);
    await tick();
    expect(s.get(0)).toBeUndefined();
    const onError = vi.fn();
    const load = vi.fn(async () => Promise.reject(new Error('x')));
    const f = new AsyncRowSource<string>({ load, pageSize: 10, onError });
    f.setView(1, 5);
    await tick();
    f.ensure(0, 4);
    await tick();
    expect(load).toHaveBeenCalledTimes(1);
    f.retry();
    await tick();
    expect(onError).toHaveBeenCalledTimes(2);
  });
  it('loadRange waits for all rows', async () => {
    const { s } = make();
    s.setView(1, 35);
    expect(await s.loadRange(8, 40)).toHaveLength(27);
  });
});

describe('scroll scale', () => {
  it('is identity below the limit', () => {
    const s = makeScale(5000, 500);
    expect(toVirtual(s, 123)).toBe(123);
    expect(toPhysical(s, 123)).toBe(123);
  });
  it('maps both ends when compressed', () => {
    const s = makeScale(40_000_000, 600);
    expect(toVirtual(s, 0)).toBe(0);
    expect(toVirtual(s, s.physical - 600)).toBe(maxVirtual(s));
    expect(toVirtual(s, toPhysical(s, 12_345_678))).toBeCloseTo(12_345_678, 3);
  });
  it('computes a stable window', () => {
    expect(visibleWindow(0, 240, 24, 100, 8)).toEqual([0, 24]);
    expect(visibleWindow(30, 240, 24, 100, 8)).toEqual([0, 24]);
    expect(visibleWindow(2160, 240, 24, 100, 8)).toEqual([80, 100]);
    expect(visibleWindow(9999, 240, 24, 10, 8)[1]).toBe(10);
    expect(visibleWindow(0, 0, 24, 0, 8)).toEqual([0, 0]);
  });
});

describe('columns', () => {
  const cols: ColumnSpec[] = [{ id: 'root', width: 8, reorderable: false, resizable: false, hideable: false }, { id: 'subject', flex: true, hideable: false }, { id: 'author' }, { id: 'date', width: 120 }, { id: 'hash', hiddenByDefault: true }];
  const ids = (c: ColumnSpec[]) => c.map((x) => x.id);
  it('applies visibility', () => {
    expect(ids(visibleColumns(cols, {}))).toEqual(['root', 'subject', 'author', 'date']);
    let s = setColumnVisible(cols[4], {}, true);
    s = setColumnVisible(cols[2], s, false);
    expect(ids(visibleColumns(cols, s))).toEqual(['root', 'subject', 'date', 'hash']);
    expect(ids(visibleColumns(cols, setColumnVisible(cols[2], s, true)))).toContain('author');
  });
  it('reorders but keeps fixed columns in place', () => {
    const s = moveColumn(cols, {}, 'date', 'subject');
    expect(ids(orderColumns(cols, s.order))).toEqual(['root', 'date', 'subject', 'author', 'hash']);
    expect(ids(orderColumns(cols, moveColumn(cols, s, 'date', null).order))).toEqual(['root', 'subject', 'author', 'hash', 'date']);
    // 保存时还不存在的列跟在其默认前驱之后。
    expect(ids(orderColumns(cols, ['date', 'subject']))).toEqual(['root', 'date', 'hash', 'subject', 'author']);
  });
  it('resizes the column on the far side of the flexible one', () => {
    const v = visibleColumns(cols, {});
    expect(resizeTarget(v, 0)).toBeNull();
    expect(resizeTarget(v, 1)).toEqual({ id: 'author', sign: -1 });
    expect(resizeTarget(v, 2)).toEqual({ id: 'date', sign: -1 });
    expect(resizeTarget(v, 3)).toBeNull();
    expect(resizeTarget([{ id: 'a' }, { id: 'b', flex: true }], 0)).toEqual({ id: 'a', sign: 1 });
  });
  it('resolves widths', () => {
    expect(columnWidth(cols[2], {}, { author: 500 })).toBe(300);
    expect(columnWidth(cols[2], { widths: { author: 500 } })).toBe(500);
    expect(columnWidth(cols[3], { widths: { date: 2 } })).toBe(24);
  });
});
