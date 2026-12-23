/** 日志标签左侧的分支面板。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Root } from '@/api/contract';
import { useTabActive } from '@/app/toolWindowContext';
import { useIncoming } from '@/features/sync/incoming';
import { tr } from '@/i18n';
import { notifyError } from '@/state/notifications';
import { useProject } from '@/state/project';
import { getSettings, patchSettings, setUiState, useSettings, useUiState } from '@/state/settings';
import { Icon, ProgressBar, SearchField, Toolbar, openMenuAt } from '@/ui';
import type { MenuEntry } from '@/ui';
import { speedSearchMatcher } from '@/ui/list';
import type { SelectReason } from '@/ui/list';
import { EXPAND_LIMIT, Tree, TreeState } from '@/ui/tree';
import type { NodeView, TreeHandle } from '@/ui/tree';
import './branches.css';
import { refIcon } from './BranchesPopup';
import { DASHBOARD_TOOLBAR, clearDashboard, dashboardMenu, setDashboard } from './dashboardActions';
import type { DashboardApi } from './dashboardActions';
import { bestMatch, buildDashboard, selectedTargets } from './dashboardModel';
import type { DashNode } from './dashboardModel';
import { toggleFavorite } from './favorites';
import { InOutBadge, inOutOf } from './InOut';
import { findMyBranches } from './myBranches';
import { reposOf } from './refs';

export interface BranchesDashboardProps {
  /** 日志当前的分支过滤，只用于让双击后的状态与日志一致。 */
  filter: string[];
  onFilter: (names: string[]) => void;
  onNavigate: (root: Root, ref: string) => void;
  onHide: () => void;
  /** 日志使用根过滤器时，只显示这些仓库的分支。 */
  roots?: Root[];
}

const DEBOUNCE = 100;

/** 展开状态按项目保存；多个日志标签共用。 */
function useTreeState(project: string): TreeState {
  const key = `branches.dashboard.${project}`;
  return useMemo(() => {
    const raw = getSettings().ui[key];
    let saved;
    try {
      saved = typeof raw === 'string' ? JSON.parse(raw) : undefined;
    } catch {
      saved = undefined;
    }
    const s = new TreeState(saved);
    let version = s.expansionVersion;
    s.subscribe(() => {
      if (s.expansionVersion === version) return;
      version = s.expansionVersion;
      setUiState(key, JSON.stringify(s.toJSON()));
    });
    return s;
  }, [key]);
}

export function BranchesDashboard({ filter, onFilter, onNavigate, onHide, roots }: BranchesDashboardProps) {
  const project = useProject((s) => s.project?.path ?? '');
  const ready = useProject((s) => s.ready);
  const all = useProject((s) => s.repos);
  const activeRoot = useProject((s) => s.activeRoot);
  const incoming = useIncoming();
  const click = useSettings((s) => s.log.branchClickAction);
  const [showTags, setShowTags] = useUiState('branches.showTags', true);
  const [byDirectory, setByDirectory] = useUiState('branches.dashboard.groupByDirectory', true);
  const [byRepository, setByRepository] = useUiState('branches.dashboard.groupByRepository', false);
  const [query, setQuery] = useState('');
  const [pattern, setPattern] = useState('');
  const [mineOnly, setMineOnly] = useState(false);
  const [mine, setMine] = useState<ReadonlySet<string> | null>(null);
  const [selected, setSelected] = useState<DashNode[]>([]);
  const active = useTabActive();
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const tree = useRef<TreeHandle<DashNode>>(null);
  const normal = useTreeState(project);
  const [filtered] = useState(() => new TreeState());

  useEffect(() => {
    const next = query.replace(/\s/g, '');
    const t = setTimeout(() => setPattern(next), DEBOUNCE);
    return () => clearTimeout(t);
  }, [query]);
  const matcher = useMemo(() => speedSearchMatcher(pattern), [pattern]);
  const rootsKey = roots?.join('\0');
  const repos = useMemo(() => (rootsKey ? all.filter((r) => rootsKey.split('\0').includes(r.root)) : all), [all, rootsKey]);

  // 引用移动后重新计算“我的分支”，其间沿用旧结果。
  const tips = useMemo(() => (mineOnly ? repos.map((r) => [...r.localBranches, ...r.remoteBranches].map((b) => `${b.name}@${b.hash}`).join()).join('\n') : ''), [repos, mineOnly]);
  const latestRepos = useRef(repos);
  latestRepos.current = repos;
  useEffect(() => {
    if (!mineOnly) return setMine(null);
    let alive = true;
    findMyBranches(latestRepos.current).then(
      (s) => alive && setMine(s),
      (e) => {
        if (!alive) return;
        setMineOnly(false);
        notifyError(tr('Could not find my branches', '无法查找我的分支'), e);
      },
    );
    return () => {
      alive = false;
    };
  }, [mineOnly, tips]);

  const nodes = useMemo(
    () => buildDashboard({ repos, groupByDirectory: byDirectory, groupByRepository: byRepository, showTags, matcher, mine: mineOnly ? mine : null }),
    [repos, byDirectory, byRepository, showTags, matcher, mineOnly, mine],
  );
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const state = matcher ? filtered : normal;
  const count = useMemo(() => {
    let n = 0;
    const walk = (l: readonly DashNode[]) => l.forEach((x) => (n++, x.children && walk(x.children)));
    walk(nodes);
    return n;
  }, [nodes]);
  const expandAll = !!matcher || count <= EXPAND_LIMIT;
  const defaultExpanded = useCallback((_: DashNode, depth: number) => expandAll || depth === 0, [expandAll]);

  // 选中项随数据刷新换成新节点；消失的去掉。
  const pick = useCallback((s: TreeState) => {
    const out: DashNode[] = [];
    const walk = (l: readonly DashNode[]) => l.forEach((x) => (s.selected.has(x.id) && out.push(x), x.children && walk(x.children)));
    walk(nodesRef.current);
    setSelected(out);
  }, []);
  useEffect(() => pick(state), [nodes, state, pick]);

  // 仅当模式变化时移动选中项。
  const lastPattern = useRef(pattern);
  useEffect(() => {
    if (lastPattern.current === pattern) return;
    lastPattern.current = pattern;
    if (!matcher) return;
    const id = bestMatch(nodesRef.current, matcher);
    filtered.select(id ? [id] : []);
    pick(filtered);
    if (id) requestAnimationFrame(() => tree.current?.scrollToRow(tree.current.rows().findIndex((r) => r.node.id === id)));
  }, [pattern, matcher, filtered, pick]);

  const targets = useMemo(() => selectedTargets(selected), [selected]);
  const filterBy = (list: readonly DashNode[]) => {
    const names = selectedTargets(list).filter((t) => t.kind !== 'tag').map((t) => t.name);
    onFilter([...(list.some((n) => n.type === 'head') ? ['HEAD'] : []), ...new Set(names)]);
  };
  const navigateTo = (list: readonly DashNode[]) => {
    const n = list.find((x) => x.type === 'head' || x.target);
    if (!n) return;
    const at = n.target ? n.target.roots.find((r) => r === activeRoot) ?? n.target.roots[0] : (repos.find((r) => r.root === activeRoot) ?? repos[0])?.root;
    if (at) onNavigate(at, n.target ? (n.target.kind === 'tag' ? `refs/tags/${n.target.name}` : n.target.name) : 'HEAD');
  };

  const api: DashboardApi = {
    nodes: selected, targets, repos, mine: mineOnly,
    filterLog: () => filterBy(selected),
    navigate: () => navigateTo(selected),
    hide: onHide,
    focusFilter: () => (document.activeElement === input.current ? tree.current?.focus() : input.current?.focus()),
    toggleMine: () => setMineOnly((v) => !v),
  };
  const published = useRef<DashboardApi | null>(null);
  useEffect(() => {
    // 多个日志标签各有一个面板，动作作用于正在显示的那个。
    if (!active) return;
    published.current = api;
    setDashboard(api);
  });
  useEffect(() => () => clearDashboard(published.current), []);

  const onSelectionChange = (list: DashNode[], reason: SelectReason) => {
    setSelected(list);
    if (reason === 'context' || reason === 'search') return;
    if (click === 'filter' && list.some((n) => n.type === 'head' || (n.target && n.target.kind !== 'tag'))) filterBy(list);
    else if (click === 'navigate' && list.length === 1) navigateTo(list);
  };

  const view = useCallback(
    (n: DashNode, info: { selected: boolean }): NodeView => {
      if (n.type !== 'ref')
        return {
          icon: n.type === 'head' ? 'branch' : n.type === 'folder' || n.type === 'remote' ? 'folder' : n.type === 'repo' ? 'twRepositories' : undefined,
          text: [{ text: n.text, main: true }],
        };
      const t = n.target!;
      const ref = { current: !!n.current, favorite: !!n.favorite, target: t };
      return {
        icon: (
          <span
            className="br-star tr-icon"
            role="button"
            aria-label={n.favorite ? tr('Unmark as Favorite', '取消标记为收藏') : tr('Mark as Favorite', '标记为收藏')}
            onMouseDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            onClick={() => void toggleFavorite([t])}
          >
            <Icon name={refIcon(ref, info.selected)} />
          </span>
        ),
        text: [{ text: n.text, main: true, bold: n.current }, ...(n.note ? [{ text: ` ${n.note}`, gray: true }] : [])],
        right: t.kind === 'local' ? <InOutBadge value={inOutOf(incoming, reposOf(t.roots), t.name)} /> : undefined,
        tooltip: n.text === t.name ? undefined : t.name,
      };
    },
    [incoming],
  );

  const clickAction = (value: 'filter' | 'navigate', text: string): MenuEntry => ({ text, checked: click === value, keepOpen: true, run: () => patchSettings({ log: { branchClickAction: getSettings().log.branchClickAction === value ? 'none' : value } }) });
  const loading = !ready || (mineOnly && !mine);
  const empty = loading ? tr('Loading Branches…', '正在加载分支…') : tr('Nothing to show', '没有可显示的内容');
  return (
    <div ref={root} className="br-side br-dashboard" data-context="branches" data-testid="branches-dashboard" data-log-filter={filter.join(' ') || undefined}>
      <Toolbar
        vertical
        className="br-side-bar"
        label={tr('Git Branches', 'Git 分支')}
        items={[
          'branches.hide', '-',
          ...DASHBOARD_TOOLBAR, '-',
          {
            icon: 'settings', text: tr('Branches Pane Settings', '分支窗格设置'),
            menu: () => [
              { header: tr('On Single Click', '单击时') },
              clickAction('filter', tr('Update Branch Filter', '更新分支筛选器')),
              clickAction('navigate', tr('Navigate Log to Branch Head', '将日志导航到分支头')),
              '-',
              { text: tr('Show Tags', '显示标记'), checked: showTags, keepOpen: true, run: () => setShowTags(!getShowTags()) },
            ],
          },
          {
            icon: 'groupByPackage', text: tr('Group By', '分组依据'),
            menu: () => [
              { text: tr('Directory', '目录'), checked: byDirectory, run: () => setByDirectory(!byDirectory) },
              { text: tr('Repository', '仓库'), checked: byRepository, visible: all.length > 1, run: () => setByRepository(!byRepository) },
            ],
          },
          { icon: 'expandAll', text: tr('Expand All', '全部展开'), run: () => tree.current?.expandAll() },
          { icon: 'collapseAll', text: tr('Collapse All', '全部折叠'), run: () => tree.current?.collapseAll() },
        ]}
      />
      <div className="br-grow">
        <div className="br-dash-search">
          <SearchField
            ref={input}
            value={query}
            onChange={setQuery}
            placeholder={tr('Branch or tag', '分支或标记')}
            className={matcher && !nodes.length ? 'br-no-match' : undefined}
            onEscape={() => tree.current?.focus()}
            onKeyDown={(e) => {
              if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter') return;
              e.preventDefault();
              if (e.key === 'Enter' && matcher) filterBy(selected);
              else tree.current?.focus();
            }}
          />
        </div>
        {loading && <ProgressBar value={null} width="100%" />}
        <Tree<DashNode>
          roots={nodes}
          view={view}
          state={state}
          defaultExpanded={defaultExpanded}
          searchText={false}
          smartExpand={false}
          multi
          empty={empty}
          ariaLabel={tr('Git Branches', 'Git 分支')}
          handleRef={tree}
          onActivate={() => filterBy(tree.current!.rows().map((r) => r.node).filter((n) => state.selected.has(n.id)))}
          onSelectionChange={onSelectionChange}
          onKeyDown={(e, list) => {
            if (e.key === ' ' && !e.metaKey && !e.ctrlKey) {
              e.preventDefault();
              void toggleFavorite(selectedTargets(list));
            } else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey && !e.nativeEvent.isComposing) {
              // 直接打字即进入搜索框，字符由浏览器写入新的焦点。
              input.current?.focus();
            }
          }}
          onContextMenu={(e) => openMenuAt({ left: e.x, top: e.y, right: e.x, bottom: e.y }, dashboardMenu)}
        />
      </div>
    </div>
  );
}

const getShowTags = () => (getSettings().ui['branches.showTags'] as boolean | undefined) ?? true;
