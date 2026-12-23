import { describe, expect, it } from 'vitest';
import { clampSelection, emptySelection, extendTo, fromRows, isRowSelected, selectAllRows, selectRow, selectedCount, selectedRows, toggleRow } from './selection';

describe('row selection', () => {
  it('extends from the anchor and shrinks back', () => {
    let s = extendTo(selectRow(5), 8);
    expect(selectedRows(s)).toEqual([5, 6, 7, 8]);
    s = extendTo(s, 3);
    expect(selectedRows(s)).toEqual([3, 4, 5]);
    expect(s).toMatchObject({ anchor: 5, lead: 3 });
  });
  it('toggles rows and merges ranges', () => {
    let s = [1, 3, 2].reduce(toggleRow, emptySelection);
    expect(s.ranges).toEqual([[1, 4]]);
    s = toggleRow(s, 2);
    expect(s.ranges).toEqual([[1, 2], [3, 4]]);
    expect(isRowSelected(s, 2)).toBe(false);
    expect(isRowSelected(s, 3)).toBe(true);
    expect(s.lead).toBe(2);
  });
  it('keeps other ranges with Mod+Shift', () => {
    expect(selectedRows(extendTo(toggleRow(selectRow(1), 5), 7, true))).toEqual([1, 5, 6, 7]);
  });
  it('selects all cheaply and clamps', () => {
    const s = selectAllRows(selectRow(7), 1_000_000);
    expect(s.ranges).toHaveLength(1);
    expect(selectedCount(s)).toBe(1_000_000);
    expect(s.lead).toBe(7);
    expect(selectedRows(s, 3)).toEqual([0, 1, 2]);
    expect(clampSelection(s, 5)).toEqual({ ranges: [[0, 5]], lead: 4, anchor: 4 });
    expect(clampSelection(s, 0)).toEqual(emptySelection);
  });
  it('builds from unsorted rows', () => {
    expect(fromRows([4, 1, 2, 2])).toEqual({ ranges: [[1, 3], [4, 5]], lead: 1, anchor: 1 });
  });
});
