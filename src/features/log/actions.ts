/** 作用于整个日志标签的动作。 */
import { registerActions, type Action, type Shortcut } from '@/actions/registry';
import type { Hash, LogFilter, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { activateToolWindow, useLayout } from '@/state/layout';
import { context } from './commitActions';
import { openGoTo } from './GoTo';
import type { LogModel } from './model';
import { activeLogModel, getLogModel, MAIN, newTabText, openLogTab } from './tabs';

/** 显示主日志标签并返回其模型；不聚焦提交表，跳转成功后再聚焦。 */
function revealMain(): LogModel | null {
  useLayout.setState({ activeGitTab: MAIN });
  activateToolWindow('git');
  return getLogModel(MAIN);
}

export function openTab(filter: LogFilter, title?: string) {
  openLogTab(filter, title);
  activateToolWindow('git');
}

export const showInLog = (root: Root, hash: Hash) => void revealMain()?.jumpTo(hash, { root, commit: true });
export const filterLogByBranch = (names: string[]) => void revealMain()?.updateFilter({ branches: names.length ? names : undefined });

/** 新标签沿用当前标签的过滤条件，不复制图选项。 */
export const copyTab = () => openTab(activeLogModel()?.state.getState().filter ?? {});

let refreshing = false;

const action = (id: string, text: () => string, run: (m: LogModel) => unknown, o: { icon?: string; shortcut?: Shortcut; context?: string; enabled?: (m: LogModel) => boolean; inTextFields?: boolean } = {}): Action => ({
  id, text, icon: o.icon, shortcut: o.shortcut, context: o.context ?? 'log', inTextFields: o.inTextFields,
  isEnabled: () => {
    const m = activeLogModel();
    return !!m && (o.enabled?.(m) ?? true);
  },
  run: async () => {
    const m = activeLogModel();
    if (m) await run(m);
  },
});

export const registerLogActions = () =>
  registerActions(
    action('log.refresh', () => tr('Refresh', '刷新'), async (m) => {
      refreshing = true;
      try {
        await m.refresh();
      } finally {
        refreshing = false;
      }
    }, { icon: 'refresh', shortcut: { mac: 'Mod+R', win: 'Ctrl+F5' }, enabled: () => !refreshing }),
    action('log.goTo', () => tr('Go to Hash/Branch/Tag', '转到哈希/分支/标记'), openGoTo, { icon: 'search', shortcut: { mac: 'Mod+F', win: ['Ctrl+F', 'Alt+F3'] } }),
    action('log.focusFilter', () => tr('Focus Text Filter', '聚焦文本过滤'), (m) => {
      if (m.filterInput && document.activeElement !== m.filterInput) {
        m.filterInput.focus();
        m.filterInput.select();
      } else m.table?.focus();
    }, { shortcut: { mac: 'Mod+L', win: 'Ctrl+L' }, inTextFields: true }),
    action('log.showDiff', () => tr('Show Diff', '显示差异'), (m) => m.changes?.openDiff(), { icon: 'diff', shortcut: { mac: 'Mod+D', win: 'Ctrl+D' }, enabled: (m) => m.state.getState().selected.length > 0 }),
    action('log.showTooltip', () => tr('Show Commit Tooltip', '显示提交提示'), (m) => m.showRefs?.(), { shortcut: { mac: ['F1', 'Ctrl+J'], win: 'Ctrl+Q' }, context: 'log.table', enabled: () => !!context()?.one }),
    action('log.back', () => tr('Back', '后退'), (m) => m.navigate(-1), { icon: 'left', shortcut: { mac: ['Mod+BracketLeft', 'Mod+Alt+Left'], win: 'Ctrl+Alt+Left' }, enabled: (m) => m.canNavigate(-1) }),
    action('log.forward', () => tr('Forward', '前进'), (m) => m.navigate(1), { icon: 'right', shortcut: { mac: ['Mod+BracketRight', 'Mod+Alt+Right'], win: 'Ctrl+Alt+Right' }, enabled: (m) => m.canNavigate(1) }),
    { ...action('log.newTab', newTabText, copyTab, { icon: 'openNewTab' }), context: undefined },
  );

