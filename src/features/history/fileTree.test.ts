import { expect, it } from 'vitest';
import { buildTree, nodeId } from './fileTree';

it('懒加载占位、忽略目录、错误', () => {
  const dirs = new Map<string, any>([
    [nodeId('/r', ''), { entries: [{ name: 'src', path: 'src', kind: 'directory' }, { name: 'bad', path: 'bad', kind: 'directory' }, { name: 'z.ts', path: 'z.ts', kind: 'file' }] }],
    [nodeId('/r', 'bad'), { error: 'boom' }],
  ]);
  const [root] = buildTree([{ root: '/r', name: 'r' }], dirs, [{ root: '/r', path: 'dist/' }, { root: '/r', path: 'a.log' }, { root: '/r', path: 'src/x.log' }]);
  expect(root.children!.map((n) => [n.name, n.kind, !!n.ignored, n.children?.map((c) => c.kind)])).toEqual([
    ['bad', 'directory', false, ['error']],
    ['dist', 'directory', true, undefined],
    ['src', 'directory', false, ['loading']],
    ['a.log', 'file', true, undefined],
    ['z.ts', 'file', false, undefined],
  ]);
});
