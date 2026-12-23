/** 日志标签的内容：分支面板、过滤栏与提交表、改动文件、提交详情、差异预览。 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { ToolWindowActions } from '@/app/toolWindowContext';
import { hasService } from '@/app/serviceUtil';
import type { Root } from '@/api/contract';
import { tr } from '@/i18n';
import { services, type DiffRequest } from '@/services';
import { useLayout } from '@/state/layout';
import { useProject } from '@/state/project';
import { useSettings, useUiState } from '@/state/settings';
import { IconButton, MenuButtonPopup, openMenuAt, ProgressBar, Splitter } from '@/ui';
import type { MenuEntry } from '@/ui';
import { BranchesDashboard } from '../branches/BranchesDashboard';
import { DiffPreview } from '../diff/DiffPreview';
import { ChangesPanel } from './ChangesPanel';
import { CommitDetailsList } from './CommitDetailsPanel';
import { commitMenu } from './commitMenu';
import { CommitTable } from './CommitTable';
import { FilterBar } from './FilterBar';
import { visibleRoots } from './filters';
import type { LogModel } from './model';
import { copyTab } from './actions';
import { getLogModel, MAIN, newTabText, setTabProp, useTabProp } from './tabs';
import { PREVIEW_RIGHT } from './viewMenus';
import './log.css';

export function LogTab({ tab = MAIN }: { tab?: string }) {
  const project = useProject((s) => s.project?.id);
  const hasRepos = useProject((s) => s.repos.length > 0);
  // 项目切换后要换成新项目的模型。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const model = useMemo(() => (project !== undefined && hasRepos ? getLogModel(tab) : null), [tab, project, hasRepos]);
  return model ? <LogView key={`${project}:${tab}`} model={model} /> : null;
}

/** 提交表与右侧面板并排所需的最小宽度；不足时上下排列。 */
const SIDE_BY_SIDE = 480;
/** 更窄时分支面板默认只留竖条，否则各栏都只剩一两个字。 */
const NARROW = 480;

function LogView({ model }: { model: LogModel }) {
  useEffect(() => void model.open(), [model]);
  const [preview, setPreview] = useState<DiffRequest | null>(null);
  const showDetails = useTabProp(model.id, 'showDetails');
  const branchesOn = useTabProp(model.id, 'showBranchesPanel');
  const { ref: view, narrow, stacked, showBranches, setNarrowBranches } = useNarrow(branchesOn);
  const showPreview = useSettings((s) => s.log.showDiffPreview);
  const [right] = useUiState(PREVIEW_RIGHT, false);
  const working = model.state((s) => s.busy > 0 || (!!s.view && !s.view.complete && !s.partial));
  const branches = model.state((s) => s.filter.branches);
  const conditions = model.state((s) => s.filter);
  const rootKey = useProject((s) => s.repos.map((r) => r.root).join('\u0000'));
  const roots = useMemo(() => visibleRoots(conditions, rootKey.split('\u0000')), [conditions, rootKey]);
  const selected = model.state((s) => s.selected);
  const total = model.state((s) => s.selectedCount);

  const onNavigate = useCallback((root: Root, hash: string) => void model.jumpTo(hash, { root, commit: true }), [model]);
  const onFilter = useCallback((names: string[]) => void model.updateFilter({ branches: names.length ? names : undefined }), [model]);
  // 窗口很窄时只收起，不改动保存的设置，窗口变宽后面板仍在。
  const onHide = useCallback(() => (narrow ? setNarrowBranches(false) : setTabProp(model.id, 'showBranchesPanel', false)), [model, narrow, setNarrowBranches]);
  const onShow = () => {
    setNarrowBranches(true);
    if (!branchesOn) setTabProp(model.id, 'showBranchesPanel', true);
  };
  const onBranch = useCallback((root: Root, ref: string) => void model.jumpTo(ref, { root }), [model]);
  const filter = useMemo(() => branches ?? [], [branches]);

  const table = (
    <div className="log-main">
      <FilterBar model={model} />
      <div className="log-progress">{working && <ProgressBar value={null} />}</div>
      <div className="log-grow">
        <CommitTable model={model} onContextMenu={(at) => openMenuAt({ left: at.x, top: at.y, right: at.x, bottom: at.y }, commitMenu)} onActivate={() => model.changes?.openDiff()} />
      </div>
    </div>
  );
  const details = (
    <Splitter
      direction={stacked ? 'horizontal' : 'vertical'} defaultSize={stacked ? 0.5 : 0.7} storageKey={stacked ? 'log.stackedDetailsSplit' : 'log.detailsSplit'} minFirst={60} minSecond={stacked ? 100 : 40} className="log-grow"
      collapsed={showDetails ? null : 'second'}
      first={<ChangesPanel model={model} onPreview={setPreview} />}
      second={showDetails ? <CommitDetailsList commits={selected} total={total} onNavigate={onNavigate} /> : null}
    />
  );
  const frame = (
    <Splitter
      direction={stacked ? 'vertical' : 'horizontal'} defaultSize={stacked ? 0.6 : 0.7} storageKey={stacked ? 'log.stackedSplit' : 'log.changesSplit'} minFirst={stacked ? 100 : 300} minSecond={stacked ? 80 : 150} className="log-grow"
      first={table} second={details}
    />
  );
  const main = (
    <Splitter
      direction={right && !stacked ? 'horizontal' : 'vertical'} defaultSize={0.7} storageKey="log.previewSplit" minFirst={100} minSecond={80} className="log-grow"
      collapsed={showPreview ? null : 'second'} first={frame} second={showPreview ? <DiffPreview request={preview} emptyText={tr('Select file to preview', '选择文件以预览')} /> : null}
    />
  );
  return (
    <div
      ref={view} className="log-view" data-context="log" onKeyDown={(e) => cycleFocus(e, model)}
      onMouseUp={(e) => {
        // 鼠标的后退、前进键。
        if (e.button !== 3 && e.button !== 4) return;
        e.preventDefault();
        void model.navigate(e.button === 3 ? -1 : 1);
      }}
    >
      <ToolWindowActions><TabActions /></ToolWindowActions>
      {!showBranches && (
        <div className="log-stripe">
          <IconButton icon="right" text={tr('Show Git Branches', '显示 Git 分支')} onClick={onShow} />
          <button type="button" className="log-stripe-label" onClick={onShow}>{tr('Branches', '分支')}</button>
        </div>
      )}
      <Splitter
        direction="horizontal" defaultSize={0.3} storageKey="log.branchesSplit" minFirst={narrow ? 140 : 160} minSecond={narrow ? 150 : 300} className="log-grow"
        collapsed={showBranches ? null : 'first'}
        first={showBranches ? <div className="log-branches"><BranchesDashboard roots={roots} filter={filter} onFilter={onFilter} onNavigate={onBranch} onHide={onHide} /></div> : null}
        second={main}
      />
    </div>
  );
}

/** 按日志区域的实际宽度决定排列方式。 */
function useNarrow(branchesOn: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(Infinity);
  const [narrowBranches, setNarrowBranches] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current!;
    // 切到别的工具窗口标签时宽度为 0，保持原来的排列。
    const measure = () => el.clientWidth > 0 && setWidth(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const narrow = width < NARROW;
  const showBranches = branchesOn && (!narrow || narrowBranches);
  const stacked = width * (showBranches ? 0.7 : 1) < SIDE_BY_SIDE;
  return { ref, narrow, stacked, showBranches, setNarrowBranches };
}

/** Tab 在分支树、提交表、改动文件树与文本过滤框之间循环。 */
function cycleFocus(e: KeyboardEvent<HTMLElement>, model: LogModel) {
  if (e.key !== 'Tab' || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
  const view = e.currentTarget;
  const stops = [
    view.querySelector<HTMLElement>('.log-branches [role=tree]'),
    model.table?.root() ?? null,
    view.querySelector<HTMLElement>('.log-changes [role=tree]'),
    model.filterInput,
  ].filter((x): x is HTMLElement => !!x && x.offsetParent !== null);
  const target = e.target as HTMLElement;
  const at = stops.findIndex((s) => s === target || s.contains(target));
  if (at < 0 || !stops.length) return;
  e.preventDefault();
  const next = stops[(at + (e.shiftKey ? -1 : 1) + stops.length) % stops.length];
  next.focus();
}

function TabActions() {
  const [open, setOpen] = useState<HTMLElement | null>(null);
  const items = (): MenuEntry[] => [
    'log.newTab',
    'file.showHistory',
    { text: tr('Show VCS Console Tab', '显示 VCS 控制台标签页'), run: () => useLayout.setState({ activeGitTab: 'console' }) },
    { action: 'git.worktrees', text: tr('Show Working Trees', '显示工作树') },
    '-',
    { text: tr('Settings…', '设置…'), icon: 'settings', disabled: !hasService('openSettings'), run: () => services.openSettings('log') },
  ];
  return (
    <>
      <IconButton icon="add" text={newTabText()} onClick={copyTab} />
      <IconButton icon="chevronDown" text={tr('More Tabs', '更多标签')} active={!!open} onClick={(e) => setOpen(open ? null : e.currentTarget)} />
      {open && <MenuButtonPopup anchor={open} items={items} onClose={() => setOpen(null)} placement="bottom-end" />}
    </>
  );
}
