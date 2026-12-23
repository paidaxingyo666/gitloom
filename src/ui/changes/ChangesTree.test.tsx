import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ChangesTree, ChangesTreeController, type ChangesNode } from './index';
import { walkTree } from '@/ui/tree/treeModel';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

it('空格只切换带复选框的节点', () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const controller = new ChangesTreeController();
  const onChange = vi.fn();
  const items = ['/a', '/b'].map((r) => ({ root: r, path: 'f.txt', status: 'modified' as const }));
  act(() =>
    root.render(
      <ChangesTree
        controller={controller}
        items={items}
        grouping={{ directory: false, repository: true }}
        repos={[{ root: '/a', name: 'a' }, { root: '/b', name: 'b' }]}
        inclusion={{ included: new Set() }}
        isCheckable={(n) => n.type === 'repo'}
        onInclusionChange={onChange}
      />,
    ),
  );
  const nodes: ChangesNode[] = [];
  walkTree(controller.roots, (n) => (nodes.push(n), true));
  const press = (...pick: ChangesNode[]) => {
    act(() => controller.state.select(pick.map((n) => n.id)));
    act(() => void host.querySelector('[tabindex="0"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true })));
  };
  const file = nodes.find((n) => n.item?.root === '/a')!;
  const repo = nodes.find((n) => n.type === 'repo' && n.root === '/b')!;
  press(file);
  expect(onChange).not.toHaveBeenCalled();
  press(file, repo);
  expect(onChange).toHaveBeenCalledOnce();
  expect(onChange.mock.calls[0][1]).toEqual({ items: [items[1]], include: true });
  act(() => root.unmount());
  host.remove();
});
