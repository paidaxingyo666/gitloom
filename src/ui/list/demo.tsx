/** 仅开发用的自检页：vite 启动后访问 /src/ui/list/demo.html?theme=light&rows=100000&lang=en */
import { StrictMode, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { FileStatus } from '@/api/contract';
import { setLanguage, tr } from '@/i18n';
import { platform } from '@/platform';
import '@/theme/base.css';
import { useThemeKind } from '@/ui/Icon';
import { ChangesTree, itemKey, useChangesTree, useSelectedItems, type ChangeItem, type ChangesGroup, type Inclusion } from '@/ui/changes';
import { Tree, type TreeNodeLike } from '@/ui/tree';
import { AsyncRowSource, Highlight, VirtualList, VirtualTable, emptySelection, selectedCount, type Column, type ColumnState, type RowSelection, type VirtualListHandle } from '@/ui/list';
import './demo.css';

const q = new URLSearchParams(location.search);
const dark = q.get('theme') !== 'light';
document.documentElement.dataset.theme = dark ? 'dark' : 'light';
document.documentElement.dataset.platform = platform;
useThemeKind.setState({ dark });
setLanguage(q.get('lang') === 'en' ? 'en' : 'zh');

interface Commit {
  hash: string;
  subject: string;
  author: string;
  date: string;
}
const WORDS = ['fix', 'Refactor', 'commit panel', '合并分支', 'feature/login', 'diff viewer', 'update README', 'rebase', 'Graph', '修复换行符'];
const commit = (i: number): Commit => ({
  hash: ((i * 2654435761) >>> 0).toString(16).padStart(8, '0'),
  subject: `${WORDS[i % 10]} #${i} ${WORDS[(i * 7) % 10]}`,
  author: ['Ada Lovelace', 'Linus', '张三', 'Grace Hopper'][i % 4],
  date: `2026/${(i % 12) + 1}/${(i % 28) + 1} ${i % 24}:${String(i % 60).padStart(2, '0')}`,
});

const COLUMNS: Column<Commit>[] = [
  { id: 'subject', title: 'Commit', flex: true, hideable: false, render: (c) => <span className="ellipsis">{c.subject}</span>, text: (c) => c.subject },
  { id: 'author', title: 'Author', render: (c) => c.author, text: (c) => c.author },
  { id: 'date', title: 'Date', render: (c) => c.date, text: (c) => c.date },
  { id: 'hash', title: 'Hash', hiddenByDefault: true, render: (c) => c.hash, text: (c) => c.hash },
];

function BigTable({ rows }: { rows: number }) {
  const source = useMemo(() => {
    const s = new AsyncRowSource<Commit>({ load: async (from, count) => (await new Promise((r) => setTimeout(r, 15)), Array.from({ length: count }, (_, i) => commit(from + i))) });
    s.setView(1, rows);
    return s;
  }, [rows]);
  const [sel, setSel] = useState<RowSelection>(emptySelection);
  const [cols, setCols] = useState<ColumnState>({});
  const ref = useRef<VirtualListHandle>(null);
  useEffect(() => void Object.assign(window, { table: ref, tableSelection: () => sel, tableColumns: () => cols }), [sel, cols]);
  return (
    <div className="demo-island" style={{ gridColumn: '1 / 3' }} data-testid="table">
      <div className="demo-bar">
        <b>{rows.toLocaleString()} rows</b>
        <span className="demo-log">selected {selectedCount(sel)}</span>
      </div>
      <VirtualTable source={source} columns={COLUMNS} columnState={cols} onColumnStateChange={setCols} header={(q.get('header') as 'full') ?? 'invisible'} rowHeight={26} selection={sel} onSelectionChange={setSel} tableRef={ref} ariaLabel="commits" onContextMenu={(e) => console.log('menu', e.row)} />
    </div>
  );
}

const ROOT = '/w/shop-app';
const REPOS = q.get('repos') === '2' ? [{ root: ROOT, name: 'shop-app', branch: 'main' }, { root: '/w/lib', name: 'common-lib', branch: 'feature/x' }] : [{ root: ROOT, name: 'shop-app', branch: 'main' }];
const file = (path: string, status: FileStatus, more: Partial<ChangeItem> = {}): ChangeItem => ({ root: ROOT, path, status, additions: path.length, deletions: path.length % 7, ...more });
const GROUPS = (link: () => void): ChangesGroup[] => [
  { id: 'c', kind: 'conflicts', title: tr('Merge Conflicts', '合并冲突'), items: [file('src/server/router.ts', 'conflict')], link: { text: tr('Resolve', '解决'), onClick: link } },
  {
    id: '1', kind: 'activeChangelist', title: 'Changes',
    items: [
      file('src/ui/cart/CartView.tsx', 'modified'), file('src/ui/cart/CartItem.tsx', 'added'), file('src/ui/checkout/index.ts', 'renamed', { oldPath: 'src/ui/checkout/main.ts' }),
      file('src/ui/checkout/pay.ts', 'renamed', { oldPath: 'src/core/pay.ts' }), file('src/server/api/orders.ts', 'deleted'), file('README.md', 'modified'), file('vendor/lib', 'modified', { submodule: true }),
      file('include/a.h', 'modified', { root: REPOS.length > 1 ? '/w/lib' : ROOT }),
    ],
  },
  { id: '2', kind: 'changelist', title: 'Experiments', items: [file('src/ui/App.tsx', 'modified')], expandByDefault: false },
  { id: 'u', kind: 'unversioned', title: tr('Unversioned Files', '未跟踪的文件'), items: [file('notes.txt', 'unversioned'), file('tmp/', 'unversioned')] },
];

function Changes() {
  const tree = useChangesTree('demo');
  const picked = useSelectedItems(tree);
  const [moved, setMoved] = useState('');
  const groups = useMemo(() => GROUPS(() => setMoved('resolve')), []);
  const [inc, setInc] = useState<Inclusion>({ included: new Set([itemKey(groups[1].items[0])]), partial: new Set([itemKey(groups[1].items[1])]) });
  const [byDir, setByDir] = useState(q.get('flat') !== '1');
  const grouping = useMemo(() => ({ directory: byDir, repository: true }), [byDir]);
  const rowActions = useMemo(() => (n: { item?: ChangeItem }) => (n.item?.status === 'conflict' ? [{ id: 'm', text: tr('Merge', '合并'), title: tr('Merge', '合并'), onClick: () => setMoved('merge') }] : n.item ? [{ id: 'r', icon: 'rollback', title: tr('Rollback', '回滚'), onClick: () => setMoved('rollback') }] : undefined), []);
  useEffect(() => void Object.assign(window, { changes: tree }), [tree]);
  return (
    <div className="demo-island" data-testid="changes">
      <div className="demo-bar">
        <label>
          <input type="checkbox" checked={byDir} onChange={(e) => setByDir(e.target.checked)} /> dirs
        </label>
        <span className="demo-log" data-testid="changes-log">
          {inc.included.size} incl · {picked.map((i) => i.path).join(', ')} {moved}
        </span>
      </div>
      <ChangesTree
        controller={tree} groups={groups} repos={REPOS} grouping={grouping} inclusion={inc} onInclusionChange={(included, c) => setInc({ included, partial: new Set([...(inc.partial ?? [])].filter((k) => !c.items.some((i) => itemKey(i) === k))) })}
        partialInfo={(i) => (inc.partial?.has(itemKey(i)) ? { included: 1, total: 3 } : undefined)} rowActions={rowActions} showBranches showLineStats={q.has('stats')}
        onOpen={(i) => setMoved(`open ${i.path}`)} onContextMenu={(e) => setMoved(`menu ${e.node?.label}`)}
        getDragPayload={(items) => (items.length ? { kind: 'changes', data: items, label: `${items.length} files` } : null)}
        canDrop={(p, g) => p.kind === 'changes' && g.kind === 'changelist'} onDrop={(p, g) => setMoved(`drop ${p.data.length} → ${g.title}`)}
      />
    </div>
  );
}

interface Node extends TreeNodeLike<Node> {
  id: string;
  name: string;
  children?: Node[];
}
function BigTree() {
  const roots = useMemo(() => Array.from({ length: 100 }, (_, i): Node => ({ id: `p${i}`, name: `module-${i}`, children: Array.from({ length: 1000 }, (_, k) => ({ id: `p${i}/${k}`, name: `SpeedSearchFile${k}.java` })) })), []);
  const view = useMemo(() => (n: Node) => ({ icon: n.children ? 'folder' : 'ft_java', text: [{ text: n.name, main: true }, ...(n.children ? [{ text: `  ${n.children.length} files`, gray: true }] : [])] }), []);
  const names = useMemo(() => ['main', 'develop', 'feature/login', 'feature/search-popup', 'release/2026.1'], []);
  return (
    <div className="demo-island" style={{ flexDirection: 'row' }}>
      <div style={{ flex: 2, minWidth: 0 }} data-testid="tree">
        <Tree<Node> roots={roots} view={view} defaultExpanded ariaLabel="files" />
      </div>
      <div style={{ flex: 1, minWidth: 0 }} data-testid="list">
        <VirtualList source={names} renderRow={(n, _i, s) => <div className="vl-content"><Highlight text={n!} ranges={s.matcher?.match(n!)} /></div>} speedSearchText={(i) => names[i]} multi={false} ariaLabel="branches" />
      </div>
      <div style={{ flex: 1, position: 'relative' }}>
        <VirtualList source={[] as string[]} renderRow={() => null} empty={tr('Nothing to show', '没有内容')} ariaLabel="empty" />
      </div>
    </div>
  );
}

/** 连续滚动并统计帧间隔，供脚本读取。 */
Object.assign(window, {
  async measureScroll(selector: string, step: number, frames: number) {
    const el = document.querySelector(selector)!;
    const times: number[] = [];
    let blanks = 0;
    await new Promise<void>((done) => {
      let last = performance.now();
      const tick = (now: number) => {
        times.push(now - last);
        last = now;
        if (times.length % 5 === 0) {
          const r = el.getBoundingClientRect();
          if (!document.elementFromPoint(r.left + 40, r.top + r.height / 2)?.closest('.vl-row')) blanks++;
        }
        el.scrollTop += step;
        if (times.length < frames) requestAnimationFrame(tick);
        else done();
      };
      requestAnimationFrame(tick);
    });
    const s = times.slice(1).sort((a, b) => a - b);
    return { avg: s.reduce((a, b) => a + b, 0) / s.length, p95: s[Math.floor(s.length * 0.95)], max: s[s.length - 1], over20ms: s.filter((t) => t > 20).length, frames: s.length, blanks, rows: document.querySelectorAll(`${selector} .vl-row`).length };
  },
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <div className="demo">
      <BigTable rows={Number(q.get('rows') ?? 100000)} />
      <Changes />
      <BigTree />
    </div>
  </StrictMode>,
);
