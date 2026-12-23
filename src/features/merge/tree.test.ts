import type { ConflictFile } from '@/api/contract';
import { describe, expect, it } from 'vitest';
import { conflictRows, conflictTree, filesUnder, isMergeable } from './tree';

const f = (path: string, root = '/r', p: Partial<ConflictFile> = {}): ConflictFile => ({ root, path, ours: 'modified', theirs: 'modified', ...p });

describe('冲突列表', () => {
  const files = [f('src/b.ts'), f('src/a/x/1.ts'), f('README.md'), f('src/a/x/2.ts')];
  it('不分组时按路径排序', () => expect(conflictTree(files, false).map((n) => n.file!.path)).toEqual(['README.md', 'src/a/x/1.ts', 'src/a/x/2.ts', 'src/b.ts']));
  it('分组时合并单链目录，目录在前', () => {
    const rows = conflictRows(conflictTree(files, true), new Set());
    expect(rows.map((r) => `${r.depth}${r.node.name}`)).toEqual(['0src', '1a/x', '21.ts', '22.ts', '1b.ts', '0README.md']);
    expect(filesUnder(rows[0].node)).toHaveLength(3);
    expect(conflictRows(conflictTree(files, true), new Set([rows[0].node.id]))).toHaveLength(2);
  });
  it('多个仓库时最外层为仓库', () => expect(conflictTree([f('a', '/x'), f('a', '/y')], true, (r) => r.slice(1)).map((n) => n.name)).toEqual(['x', 'y']));
  it('不能合并的文件', () => {
    expect(isMergeable(f('a', '/r', { ours: 'deleted', theirs: 'deleted' }))).toBe(false);
    expect(isMergeable(f('a', '/r', { submodule: true }))).toBe(false);
    expect(isMergeable(f('a', '/r', { ours: 'deleted' }))).toBe(true);
  });
});
