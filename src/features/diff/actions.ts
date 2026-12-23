/** 差异动作：统一作用于当前差异面板。 */
import type { Action } from '@/actions/registry';
import { tr } from '@/i18n';
import { useDialogs } from '@/state/dialogs';
import { getSettings, setUiState } from '@/state/settings';
import { type DiffController, activeDiff } from './controller';
import { affectedHunks, commitSelected, moveSelected, singleHunk, toggleSelected } from './lst';
import { setWindowMode, WINDOW_KEY } from './open';
import { COMBINED_KEY } from './Panel';
import type { Side } from './model';
import { canCompareClipboard, compareWithClipboard, openBlankDiff } from './temporary';

type Def = Omit<Action, 'text' | 'run' | 'isEnabled'> & { text: () => string; enabled?: (c: DiffController) => boolean; run: (c: DiffController) => void };

const def = ({ enabled, run, ...a }: Def): Action => ({
  context: 'diff',
  ...a,
  isEnabled() {
    const c = activeDiff();
    return !!c && (enabled?.(c) ?? true);
  },
  run() {
    const c = activeDiff();
    if (c) run(c);
  },
});
const both = (mac: string, win = mac) => ({ mac, win });

const copySide = (s: Side) => (c: DiffController) => c.api?.copySide?.(s) ?? null;
const canApply = (s: Side) => (c: DiffController) => c.info?.kind === 'two' && !!c.api?.canApply(s) && c.api.selected().some((x) => !x.skipped);
/** 只还原涉及的整块，等同于接受左侧。 */
const canRollback = (c: DiffController) => !!c.info?.local && canApply('left')(c);

export const diffActions = (): Action[] => [
  def({ id: 'diff.next', text: () => tr('Next Difference', '下一处差异'), icon: 'down', shortcut: both('F7'), enabled: (c) => c.canStep(1), run: (c) => c.step(1) }),
  def({ id: 'diff.prev', text: () => tr('Previous Difference', '上一处差异'), icon: 'up', shortcut: both('Shift+F7'), enabled: (c) => c.canStep(-1), run: (c) => c.step(-1) }),
  def({ id: 'diff.nextFile', text: () => tr('Compare Next File', '比较下一个文件'), icon: 'right', shortcut: both('Ctrl+Shift+Right', 'Alt+Shift+Right'), enabled: (c) => c.canStepFile(1), run: (c) => c.stepFile(1) }),
  def({ id: 'diff.prevFile', text: () => tr('Compare Previous File', '比较上一个文件'), icon: 'left', shortcut: both('Ctrl+Shift+Left', 'Alt+Shift+Left'), enabled: (c) => c.canStepFile(-1), run: (c) => c.stepFile(-1) }),
  def({ id: 'diff.goToChange', text: () => tr('Go To Change', '转到更改'), enabled: (c) => c.request.files.length > 1, run: (c) => c.chooseFile() }),
  def({ id: 'diff.switchSide', text: () => tr('Focus Opposite Diff Pane', '切换到对侧编辑器'), shortcut: both('Ctrl+Shift+Tab'), enabled: (c) => !!c.api?.switchSide, run: (c) => c.api?.switchSide?.() }),
  def({ id: 'diff.acceptLeft', text: () => tr('Accept Left Side', '接受左侧'), shortcut: both('Mod+Ctrl+Right', 'Ctrl+Alt+R'), enabled: (c) => canApply('left')(c) || !!copySide('left')(c), run: (c) => (copySide('left')(c) ?? (() => c.api!.apply('left', false)))() }),
  def({ id: 'diff.acceptRight', text: () => tr('Accept Right Side', '接受右侧'), shortcut: both('Mod+Ctrl+Left', 'Ctrl+Alt+A'), enabled: (c) => canApply('right')(c) || !!copySide('right')(c), run: (c) => (copySide('right')(c) ?? (() => c.api!.apply('right', false)))() }),
  def({ id: 'diff.appendLeft', text: () => tr('Append Left Side', '追加左侧'), enabled: canApply('left'), run: (c) => c.api!.apply('left', true) }),
  def({ id: 'diff.appendRight', text: () => tr('Append Right Side', '追加右侧'), enabled: canApply('right'), run: (c) => c.api!.apply('right', true) }),
  def({ id: 'diff.rollbackLines', text: () => tr('Rollback Lines', '回滚行'), icon: 'rollback', shortcut: both('Mod+Alt+Z', 'Ctrl+Alt+Z'), enabled: canRollback, run: (c) => c.api!.apply('left', false) }),
  def({
    id: 'diff.moveToChangelist', text: () => tr('Move to Another Changelist…', '移动到其他变更列表…'), shortcut: both('Mod+Shift+M', 'Alt+Shift+M'),
    enabled: (c) => !!c.info?.local && !!c.api && affectedHunks(c.info.local.info.hunks, c.api.target()).length > 0,
    run: (c) => void moveSelected(c.info!.local!, c.api!.target()),
  }),
  def({
    id: 'diff.includeLines', text: () => tr('Include Lines into Commit', '将行包含到提交'),
    enabled: (c) => !!c.info?.local && !!c.api && affectedHunks(c.info.local.info.hunks, c.api.target()).length > 0,
    run: (c) => toggleSelected(c.info!.local!, c.api!.target()),
  }),
  def({
    id: 'diff.commitHunk', text: () => tr('Commit This Change…', '提交此更改…'),
    enabled: (c) => !!c.info?.local && !!c.api && !!singleHunk(c.info.local, c.api.target()),
    run: (c) => void commitSelected(c.info!.local!, c.api!.target(), c.api!.hintRect()),
  }),
  def({ id: 'diff.editSource', text: () => tr('Edit Source', '编辑源文件'), icon: 'edit', shortcut: { mac: ['F4', 'Mod+Down'], win: 'F4' }, enabled: (c) => !!c.file && c.file.status !== 'deleted' && c.file.right.ref.kind !== 'text' && !!c.api, run: (c) => c.editSource() }),
  def({ id: 'diff.settings', text: () => tr('Diff Actions', '差异操作'), shortcut: both('Mod+Shift+D', 'Ctrl+Shift+D'), run: (c) => c.showSettings() }),
  def({ id: 'diff.toggleBlock', text: () => tr('Collapse/Expand File', '折叠或展开文件'), shortcut: both('Mod+Escape', 'Ctrl+Escape'), enabled: (c) => !!c.toggleBlock, run: (c) => c.toggleBlock!() }),
  {
    id: 'diff.showInTab', text: () => tr('Show Diff in Editor Tab', '在编辑器标签页中显示差异'), context: 'diff',
    isChecked: () => !getSettings().ui[WINDOW_KEY],
    run() {
      const c = activeDiff();
      setWindowMode(false);
      c?.moveTo?.('tab');
    },
  },
  {
    id: 'diff.showInWindow', text: () => tr('Show Diff in Separate Window', '在单独的窗口中显示差异'), context: 'diff',
    isChecked: () => !!getSettings().ui[WINDOW_KEY],
    run() {
      const c = activeDiff();
      setWindowMode(true);
      if (!useDialogs.getState().stack.length) c?.moveTo?.('window');
    },
  },
  {
    id: 'diff.showCombined', text: () => tr('Show All Files in One Diff View', '在一个差异视图中显示所有文件'), context: 'diff',
    isChecked: () => !!getSettings().ui[COMBINED_KEY],
    run: () => setUiState(COMBINED_KEY, !getSettings().ui[COMBINED_KEY]),
  },
  { id: 'diff.compareWithClipboard', text: () => tr('Compare with Clipboard', '与剪贴板比较'), icon: 'diffWithClipboard', isEnabled: canCompareClipboard, run: compareWithClipboard },
  { id: 'diff.blank', text: () => tr('Open Blank Diff Window', '打开空白差异窗口'), icon: 'diff', run: openBlankDiff },
];
