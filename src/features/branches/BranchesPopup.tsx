/** 分支弹窗：搜索、动作、仓库与引用树，右侧子菜单。焦点始终留在搜索框。 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent, ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { eventShortcut, getAction, normalizeShortcut, runAction, shortcutsOf } from '@/actions/registry';
import type { Root } from '@/api/contract';
import { isFetching } from '@/features/sync/fetch';
import { useIncoming } from '@/features/sync/incoming';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { useProject } from '@/state/project';
import { patchSettings, useSettings, useUiState } from '@/state/settings';
import { Banner, Icon, IconButton, MenuButtonPopup, Popup, SearchField, Spinner, cx, isIme, tip, useActionViews, usePersisted } from '@/ui';
import type { MenuEntry } from '@/ui';
import type { Anchor } from '@/ui/Popup';
import { Highlight, speedSearchMatcher } from '@/ui/list';
import './popup.css';
import { branchMenu } from './branchMenu';
import { toggleFavorite } from './favorites';
import { InOutBadge, inOutOf } from './InOut';
import { truncateName } from './names';
import { buildPopup, initialRow, isSelectable, moveRow, preferredRow } from './popupModel';
import type { PopupAction, PopupRow } from './popupModel';
import { haveDiverged, localBranch, reposOf, widgetText } from './refs';

const ROW = 24;
const SEPARATOR = 9;
const DEBOUNCE = 100;
const SUBMENU_DELAY = 200;
export const POPUP_SIZE_KEY = 'branches';

const OPERATIONS = ['git.resolveConflicts', 'git.continueRebase', 'git.skipRebase', 'git.abortRebase', 'git.abortMerge', 'git.continueCherryPick', 'git.abortCherryPick', 'git.abortRevert'];
const ACTIONS = ['git.update', 'git.commit', 'git.push', '-', ...OPERATIONS, '-', 'git.newBranch', 'git.checkoutRevision'];

const groupText = (kind: string, common: boolean) =>
  kind === 'recent' ? tr('Recent', '最近')
  : kind === 'local' ? (common ? tr('Common Local Branches', '共同的本地分支') : tr('Local', '本地'))
  : kind === 'remote' ? (common ? tr('Common Remote Branches', '共同的远程分支') : tr('Remote', '远程'))
  : common ? tr('Common Tags', '共同的标记') : tr('Tags', '标记');

/** 展开状态：顶层两级按项目保存，更深的只在内存里。 */
const deep: Record<string, Record<string, boolean>> = {};
function useExpanded(): [Record<string, boolean>, (key: string, v: boolean) => void] {
  const project = useProject((s) => s.project?.path ?? '');
  const [saved, save] = useUiState<Record<string, boolean>>(`branches.popup.expanded.${project}`, {});
  const [version, bump] = useState(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const merged = useMemo(() => ({ ...deep[project], ...saved }), [saved, project, version]);
  return [
    merged,
    (key, v) => {
      if (key.split('/').length <= 2) save({ [key]: v });
      else {
        (deep[project] ??= {})[key] = v;
        bump((n) => n + 1);
      }
    },
  ];
}

interface PanelProps {
  /** 只显示这个仓库（从仓库行进入）。 */
  repo?: Root;
  anchor: Anchor;
  group: object;
  autoFocus?: boolean;
  onCloseAll: () => void;
  onBack?: () => void;
}

export function BranchesPanel({ repo: only, anchor, group, autoFocus, onCloseAll, onBack }: PanelProps) {
  const allRepos = useProject((s) => s.repos);
  const activeRoot = useProject((s) => s.activeRoot);
  const sync = useSettings((s) => s.git.syncBranches);
  const [showRecent, setShowRecent] = useUiState('branches.showRecent', true);
  const [showTags, setShowTags] = useUiState('branches.showTags', true);
  const [groupByPrefix, setGroupByPrefix] = useUiState('branches.groupByPrefix', true);
  const [filterActions, setFilterActions] = useUiState('branches.filterActions', true);
  const [filterRepos, setFilterRepos] = useUiState('branches.filterRepositories', true);
  const [size, setSize] = usePersisted<object | null>(`popup.${POPUP_SIZE_KEY}`, null);
  const [expanded, setExpanded] = useExpanded();
  const incoming = useIncoming();
  const views = useActionViews([...ACTIONS, 'git.fetch']);
  const [query, setQuery] = useState('');
  const [pattern, setPattern] = useState('');
  const [active, setActive] = useState<string | null>(null);
  const [sub, setSub] = useState<{ key: string; keyboard: boolean } | null>(null);
  const [settingsAt, setSettingsAt] = useState<HTMLElement | null>(null);
  const [scroll, setScroll] = useState({ top: 0, height: 600 });
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const mouse = useRef({ x: -1, y: -1 });
  const id = useId();

  const repos = useMemo(() => (only ? allRepos.filter((r) => r.root === only) : allRepos), [allRepos, only]);
  const multi = repos.length > 1;
  const scope = useMemo(() => (multi && !sync ? repos.filter((r) => r.root === (activeRoot ?? repos[0].root)) : repos), [repos, multi, sync, activeRoot]);

  useEffect(() => {
    // “/” 与空白不算过滤条件。
    const next = query.replace(/\s/g, '');
    const t = setTimeout(() => setPattern(next === '/' ? '' : next), DEBOUNCE);
    return () => clearTimeout(t);
  }, [query]);
  useEffect(() => () => clearTimeout(timer.current), []);

  const actions = useMemo<(PopupAction | null)[]>(() => {
    const out: (PopupAction | null)[] = [];
    // 单个仓库的弹窗只保留作用于该仓库的内容。
    if (only) return out;
    ACTIONS.forEach((a, i) => {
      const v = views[i];
      if (a === '-') out.push(null);
      else if (v?.visible && (v.enabled || !OPERATIONS.includes(a))) out.push({ id: a, text: v.text, icon: OPERATIONS.includes(a) ? v.icon : undefined, shortcut: v.shortcut, disabled: !v.enabled, reason: v.enabled ? undefined : v.description });
    });
    return out;
    // views 每次渲染都是新对象，按内容比较。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(views), only]);

  const matcher = useMemo(() => speedSearchMatcher(pattern), [pattern]);
  const rows = useMemo(
    () => buildPopup({ actions, repos, scope, showRecent, showTags, groupByPrefix, filterActions, filterRepos, expanded, matcher }),
    [actions, repos, scope, showRecent, showTags, groupByPrefix, filterActions, filterRepos, expanded, matcher],
  );
  const offsets = useMemo(() => {
    const out = [0];
    for (const r of rows) out.push(out[out.length - 1] + (r.type === 'separator' ? SEPARATOR : ROW));
    return out;
  }, [rows]);
  const index = rows.findIndex((r) => r.key === active);

  // 模式变化时重新预选；数据刷新时保持当前行。
  const selectedFor = useRef<typeof matcher | undefined>(undefined);
  useLayoutEffect(() => {
    if (selectedFor.current === matcher && index >= 0) return;
    const fresh = selectedFor.current !== matcher;
    selectedFor.current = matcher;
    const i = matcher ? preferredRow(rows, matcher) : initialRow(rows, scope);
    setActive(rows[i]?.key ?? null);
    if (fresh) setSub(null);
    reveal(i, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [matcher, rows]);
  useEffect(() => {
    if (sub && !rows.some((r) => r.key === sub.key)) setSub(null);
  }, [rows, sub]);

  const reveal = (i: number, center = false) => {
    const el = list.current;
    if (!el || i < 0) return;
    const top = offsets[i];
    const bottom = offsets[i + 1];
    if (top >= el.scrollTop && bottom <= el.scrollTop + el.clientHeight) return;
    if (center) el.scrollTop = top - (el.clientHeight - ROW) / 2;
    else el.scrollTop = top < el.scrollTop ? top : bottom - el.clientHeight;
  };
  const move = (i: number) => {
    clearTimeout(timer.current);
    if (i < 0) return;
    setSub(null);
    setActive(rows[i].key);
    reveal(i);
  };

  const canOpen = (r: PopupRow | undefined) => r?.type === 'ref' || (r?.type === 'repo' && !r.expanded);
  const activate = (r: PopupRow | undefined, keyboard: boolean) => {
    if (!r || !isSelectable(r)) return;
    if (r.type === 'action') {
      // 先卸载弹窗并归还焦点，动作才能拿到正确的上下文。
      flushSync(onCloseAll);
      runAction(r.action.id);
    } else if (r.type === 'group') {
      if (!matcher) setExpanded(r.key, !r.expanded);
    } else if (canOpen(r)) setSub({ key: r.key, keyboard });
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (isIme(e.nativeEvent)) return;
    const row = rows[index];
    switch (e.key) {
      case 'ArrowDown': move(moveRow(rows, index, 1)); break;
      case 'ArrowUp': move(moveRow(rows, index < 0 ? 0 : index, -1)); break;
      case 'Home': move(moveRow(rows, -1, 1)); break;
      case 'End': move(moveRow(rows, 0, -1)); break;
      case 'PageDown':
      case 'PageUp': {
        const page = Math.max(1, Math.floor((list.current?.clientHeight ?? 300) / ROW) - 1);
        const to = e.key === 'PageDown' ? Math.min(rows.length - 1, index + page) : Math.max(0, index - page);
        move(isSelectable(rows[to]) ? to : moveRow(rows, to, e.key === 'PageDown' ? -1 : 1));
        break;
      }
      case 'Enter': activate(row, true); break;
      case 'ArrowRight':
        if (canOpen(row)) activate(row, true);
        else if (row?.type === 'group' && !row.expanded) setExpanded(row.key, true);
        else return;
        break;
      case 'ArrowLeft':
        if (sub) setSub(null);
        else if (row?.type === 'group' && row.expanded && !matcher) setExpanded(row.key, false);
        else if (onBack && !query) onBack();
        else return;
        break;
      case ' ':
        if (row?.type === 'ref') void toggleFavorite([row.target]);
        break;
      default:
        if (e.code === 'KeyF' && (isMac ? e.metaKey : e.ctrlKey)) input.current?.select();
        else {
          const pressed = eventShortcut(e.nativeEvent);
          const hit = actions.find((a) => a && !a.disabled && shortcutsOf(getAction(a.id)!).some((s) => normalizeShortcut(s) === pressed));
          if (!hit) return;
          flushSync(onCloseAll);
          runAction(hit.id);
        }
    }
    e.preventDefault();
    e.nativeEvent.stopPropagation();
  };

  const onHover = (e: MouseEvent, r: PopupRow) => {
    if (mouse.current.x === e.clientX && mouse.current.y === e.clientY) return;
    mouse.current = { x: e.clientX, y: e.clientY };
    if (!isSelectable(r)) return;
    if (sub?.key === r.key) return clearTimeout(timer.current);
    if (active !== r.key && !sub) setActive(r.key);
    clearTimeout(timer.current);
    // 延迟切换，给鼠标斜向移入子菜单留出时间。
    timer.current = setTimeout(() => {
      setActive(r.key);
      setSub(canOpen(r) ? { key: r.key, keyboard: false } : null);
      input.current?.focus({ preventScroll: true });
    }, SUBMENU_DELAY);
  };

  const settingsMenu = (): MenuEntry[] => {
    const toggle = (text: string, checked: boolean, set: (v: boolean) => void): MenuEntry => ({ text, checked, keepOpen: true, run: () => set(!checked) });
    return [
      multi && { header: tr('Add in Search Results', '添加到搜索结果') },
      !only && toggle(multi ? tr('Actions', '操作') : tr('Show Actions in Search Results', '在搜索结果中显示操作'), filterActions, setFilterActions),
      multi && toggle(tr('Repositories', '仓库'), filterRepos, setFilterRepos),
      '-',
      toggle(tr('Group by Prefix', '按前缀分组'), groupByPrefix, setGroupByPrefix),
      allRepos.length > 1 && toggle(tr('Execute Branch Operations on All Roots', '在所有根上执行分支操作'), sync, (v) => void patchSettings({ git: { syncBranches: v } })),
      toggle(tr('Show Recent Branches', '显示最近的分支'), showRecent, setShowRecent),
      toggle(tr('Show Tags', '显示标记'), showTags, setShowTags),
      '-',
      { text: tr('Restore Popup Size', '还原弹窗大小'), disabled: !size, run: () => setSize(null) },
    ];
  };

  const fetching = isFetching();
  const hasActions = filterActions && !only;
  const placeholder =
    hasActions && multi && filterRepos ? tr('Search for branches, actions and repositories', '搜索分支、操作和仓库')
    : hasActions ? tr('Search for branches and actions', '搜索分支和操作')
    : multi && filterRepos ? tr('Search for branches and repositories', '搜索分支和仓库')
    : tr('Search for branches', '搜索分支');

  const right = (r: PopupRow): ReactNode => {
    if (r.type === 'action') return r.action.shortcut;
    if (r.type === 'repo') return r.expanded ? null : truncateName(widgetText(r.repo, false).text, 40);
    if (r.type !== 'ref' || r.target.kind !== 'local') return null;
    const names = new Set(reposOf(r.target.roots).map((x) => localBranch(x, r.target.name)?.tracking?.upstream));
    const [upstream] = names;
    return names.size === 1 && upstream ? truncateName(upstream, 40) : null;
  };
  const icon = (r: PopupRow): ReactNode => {
    if (r.type === 'action') return r.action.icon ? <Icon name={r.action.icon} disabled={r.action.disabled} /> : null;
    if (r.type === 'repo') return <Icon name="twRepositories" />;
    if (r.type === 'group') return r.folder ? <Icon name="folder" /> : null;
    if (r.type !== 'ref') return null;
    const name = refIcon(r, active === r.key);
    return (
      <span
        className="brp-star"
        onClick={(e) => {
          e.stopPropagation();
          void toggleFavorite([r.target]);
        }}
        {...tip(r.favorite ? tr('Unmark as Favorite', '取消标记为收藏') : tr('Mark as Favorite', '标记为收藏'))}
      >
        <Icon name={name} />
      </span>
    );
  };

  const total = offsets[offsets.length - 1];
  const widest = useMemo(() => rows.reduce((n, r) => (r.type === 'ref' ? Math.max(n, r.depth * 16 + r.text.length * 7 + String(right(r) ?? '').length * 7) : n), 0), [rows]); // eslint-disable-line react-hooks/exhaustive-deps
  const naturalWidth = useRef(0);
  // 过滤时不让弹窗忽宽忽窄。
  naturalWidth.current = Math.max(naturalWidth.current, Math.min(620, Math.max(375, widest + 110)));
  let first = 0;
  while (first < rows.length && offsets[first + 1] < scroll.top - 200) first++;
  let last = first;
  while (last < rows.length && offsets[last] < scroll.top + scroll.height + 200) last++;
  const subRow = sub && rows.find((r) => r.key === sub.key);
  const rowElement = (key: string) => list.current?.querySelector(`[data-key="${CSS.escape(key)}"]`) ?? null;

  // 列表高度由弹窗布局决定，随尺寸变化重新测量。
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    const measure = () => setScroll((s) => (s.height === el.clientHeight ? s : { ...s, height: el.clientHeight }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return (
    <Popup
      anchor={anchor}
      placement={onBack ? 'right-start' : 'bottom-start'}
      gap={onBack ? 2 : 4}
      group={group}
      autoFocus={autoFocus}
      resizable
      sizeKey={onBack ? undefined : POPUP_SIZE_KEY}
      minWidth={375}
      minHeight={300}
      className="brp"
      style={{ width: naturalWidth.current }}
      aria-label={tr('Git Branches', 'Git 分支')}
      onClose={(r) => (r === 'escape' && onBack ? onBack() : onCloseAll())}
    >
      <div className="brp-body" data-testid="branches-popup" onKeyDown={onKeyDown}>
        <div className="brp-head">
          <SearchField
            ref={input}
            className="brp-search"
            value={query}
            onChange={(v) => {
              setQuery(v);
              setSub(null);
            }}
            placeholder={placeholder}
            autoFocus
          />
          <IconButton
            icon={fetching ? 'refresh' : 'fetch'}
            text={fetching ? tr('Fetching…', '正在获取…') : tr('Fetch All Remotes', '获取所有远程')}
            disabled={fetching || !views[ACTIONS.length]?.enabled}
            className={cx(fetching && 'brp-fetching')}
            onClick={() => runAction('git.fetch')}
          />
          {fetching && <Spinner className="brp-spinner" />}
          <IconButton icon="settings" text={tr('Settings', '设置')} aria-haspopup="menu" aria-expanded={!!settingsAt} onClick={(e) => setSettingsAt(settingsAt ? null : e.currentTarget)} />
        </div>
        {multi && sync && haveDiverged(repos) && <Banner type="warning">{tr('Branches have diverged', '分支已分歧')}</Banner>}
        <div
          ref={list}
          className="plist brp-list"
          role="tree"
          aria-label={tr('Branches', '分支')}
          aria-activedescendant={index >= 0 ? `${id}-${index}` : undefined}
          onScroll={(e) => {
            const { scrollTop: top, clientHeight: height } = e.currentTarget;
            setScroll({ top, height });
          }}
          onMouseDown={(e) => e.preventDefault()}
          onMouseLeave={() => {
            mouse.current = { x: -1, y: -1 };
            if (!sub) clearTimeout(timer.current);
          }}
        >
          <div className="plist-inner" style={{ height: total }}>
            {rows.slice(first, last).map((r, k) => {
              const i = first + k;
              if (r.type === 'separator') return <div key={r.key} className="plist-slot" style={{ top: offsets[i] }}><div className="plist-sep" role="separator" /></div>;
              const depth = 'depth' in r ? r.depth : 0;
              const label = r.type === 'action' ? r.action.text : r.type === 'repo' ? r.repo.name : r.type === 'group' ? (r.folder ? r.text : groupText(r.kind, r.common)) : truncateName(r.text);
              const ranges = 'ranges' in r && (r.type !== 'ref' || label === r.text) ? r.ranges : null;
              const extra = right(r);
              return (
                <div key={r.key} className="plist-slot" style={{ top: offsets[i] }}>
                  <div
                    id={`${id}-${i}`}
                    data-key={r.key}
                    data-type={r.type}
                    role="treeitem"
                    aria-level={depth + 1}
                    aria-selected={r.key === active}
                    aria-expanded={r.type === 'group' ? r.expanded : undefined}
                    aria-haspopup={canOpen(r) ? 'menu' : undefined}
                    aria-disabled={!isSelectable(r) || undefined}
                    className={cx('plist-row', (sub ? sub.key : active) === r.key && 'plist-active', !isSelectable(r) && 'plist-disabled')}
                    style={{ paddingLeft: 8 + depth * 16 }}
                    onMouseMove={(e) => onHover(e, r)}
                    onClick={() => {
                      clearTimeout(timer.current);
                      setActive(r.key);
                      if (sub?.key !== r.key) activate(r, false);
                    }}
                    {...tip(r.type === 'action' ? r.action.reason : r.type === 'ref' && label !== r.text ? r.target.name : undefined)}
                  >
                    {r.type === 'group' && <Icon name={r.expanded ? 'chevronDown' : 'chevronRight'} className="brp-arrow" />}
                    {r.type === 'ref' && depth > 0 && <span className="brp-arrow" />}
                    {(r.type === 'ref' || r.type === 'repo' || (r.type === 'group' && r.folder) || (r.type === 'action' && r.action.icon)) && <span className="plist-icon">{icon(r)}</span>}
                    <span className={cx('plist-text', r.type === 'ref' && r.current && 'plist-bold')}><Highlight text={label} ranges={ranges} /></span>
                    {r.type === 'ref' && r.target.kind === 'local' && <InOutBadge value={inOutOf(incoming, reposOf(r.target.roots), r.target.name)} />}
                    {extra && <span className="plist-trailing ellipsis">{extra}</span>}
                    {canOpen(r) && <Icon name="chevronRight" className="plist-chevron" />}
                  </div>
                </div>
              );
            })}
          </div>
          {!rows.length && (
            <div className="plist-empty">{hasActions || (multi && filterRepos) ? tr(`'${pattern}' not found`, `未找到“${pattern}”`) : tr(`Branch '${pattern}' not found`, `未找到分支“${pattern}”`)}</div>
          )}
        </div>
      </div>
      {settingsAt && <MenuButtonPopup anchor={settingsAt} items={settingsMenu} placement="bottom-end" group={group} onClose={() => setSettingsAt(null)} onBack={() => setSettingsAt(null)} />}
      {sub && subRow?.type === 'ref' && (
        <MenuButtonPopup
          key={`${sub.key} ${sub.keyboard}`}
          anchor={rowElement(sub.key)}
          placement="right-start"
          items={() => branchMenu(subRow.target)}
          group={group}
          label={subRow.target.name}
          autoFocus={sub.keyboard}
          selectFirst={sub.keyboard}
          onClose={onCloseAll}
          onBack={() => setSub(null)}
        />
      )}
      {sub && subRow?.type === 'repo' && <BranchesPanel key={sub.key} repo={subRow.repo.root} anchor={rowElement(sub.key)} group={group} onCloseAll={onCloseAll} onBack={() => setSub(null)} />}
    </Popup>
  );
}

/** 普通分支被选中时显示空心星，提示可以点击收藏。 */
export function refIcon(r: { current: boolean; favorite: boolean; target: { kind: string } }, selected = false): string {
  if (r.current) return r.favorite ? 'currentBranchFavoriteLabel' : 'currentBranchLabel';
  if (r.favorite) return 'favorite';
  if (selected) return 'favoriteEmpty';
  return r.target.kind === 'tag' ? 'branchLabel' : 'branch';
}

