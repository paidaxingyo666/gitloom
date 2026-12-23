import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { LineRange } from '@/api/contract';
import type { FoldModel } from '@/ui/editor';
import { useFolds } from './shared';
import type { ViewSettings } from './settings';

vi.mock('@/api/client', async (original) => ({ ...(await original<object>()), rpc: vi.fn(), on: () => () => {} }));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const A: LineRange[][] = [[[50, 51], [50, 51]]];
const B: LineRange[][] = [[[52, 53], [52, 53]]];
let model: FoldModel;
const Probe = ({ id, ranges, collapse }: { id: string; ranges: LineRange[][]; collapse: boolean }) => {
  model = useFolds(id, ranges, [100, 100], { contextLines: 4, collapseUnchanged: collapse } as ViewSettings, true);
  return null;
};

it('切换“折叠未变更片段”立即作用于已打开的文件，其余时候保留手工展开的状态', () => {
  const root = createRoot(document.createElement('div'));
  const show = (id: string, collapse: boolean, ranges = A) => act(() => root.render(<Probe id={id} ranges={ranges} collapse={collapse} />));
  show('a', true);
  expect(model.visible()).toHaveLength(2);
  show('a', false);
  expect(model.visible()).toHaveLength(0);
  show('a', true);
  expect(model.allCollapsed()).toBe(true);
  model.expand(model.visible()[0].id);
  show('a', true, B);
  expect(model.allCollapsed()).toBe(false);

  // 设置在看别的文件时变化，回来后同样生效。
  show('b', true);
  show('b', false);
  show('a', false, B);
  expect(model.visible()).toHaveLength(0);
  act(() => root.unmount());
});
