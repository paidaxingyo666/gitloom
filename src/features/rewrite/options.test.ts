import { expect, it } from 'vitest';
import { isExcluded, MERGE_OPTIONS, restoreOptions, toggled } from './options';

const excluded = (...on: any[]) => MERGE_OPTIONS.filter((o) => isExcluded(o, new Set(on))).map((o) => o.id);

it('合并选项互斥', () => {
  expect(excluded('--no-ff')).toEqual(['--ff-only', '--squash']);
  expect(excluded('-m')).toEqual(['--ff-only', '--squash', '--no-commit']);
  expect(excluded('--no-verify', '--allow-unrelated-histories')).toEqual([]);
});
it('互斥关系对称', () => {
  for (const a of MERGE_OPTIONS) for (const b of a.excludes ?? []) expect(MERGE_OPTIONS.find((o) => o.id === b)!.excludes).toContain(a.id);
});
it('恢复时丢弃未知与冲突项', () => {
  expect([...restoreOptions(MERGE_OPTIONS, ['--squash', '--no-ff', 'x'])]).toEqual(['--no-ff']);
  expect(restoreOptions(MERGE_OPTIONS, null).size).toBe(0);
  expect([...toggled(new Set(['a', 'b']), 'a')]).toEqual(['b']);
});
