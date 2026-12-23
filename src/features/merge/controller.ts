/** 当前合并窗口的操作入口：工具栏、右键菜单与快捷键共用这一份动作。 */
import { registerActions, type Action } from '@/actions/registry';
import { tr } from '@/i18n';
import type { ApplySide, Side } from './model';

export interface MergeController {
  canStep(dir: 1 | -1): boolean;
  step(dir: 1 | -1): void;
  canApplyAll(side: ApplySide): boolean;
  applyAll(side: ApplySide): void;
  canMagic(): boolean;
  magic(): void;
  /** 对选区（或光标处）内的变更执行。 */
  canSelected(op: SelectedOp): boolean;
  selected(op: SelectedOp): void;
  canUndo(): boolean;
  canRedo(): boolean;
  undo(): void;
  redo(): void;
  switchPane(): void;
  showSettings(): void;
  ready(): boolean;
}

export type SelectedOp = `${'accept' | 'resolve'}:${Side}` | 'auto' | 'ignore';

const stack: MergeController[] = [];
const top = () => stack[stack.length - 1];

export function activate(c: MergeController): () => void {
  stack.push(c);
  return () => void stack.splice(stack.indexOf(c), 1);
}

/** 查找框里的撤销属于输入框自己。 */
const inField = () => !!document.activeElement?.matches('input, textarea');

const act = (a: Pick<Action, 'id' | 'text' | 'icon' | 'shortcut' | 'description'>, enabled: (c: MergeController) => boolean, run: (c: MergeController) => void): Action => ({
  ...a,
  context: 'merge',
  hidden: true,
  isEnabled: () => !!top()?.ready() && enabled(top()),
  run: () => run(top()),
});

registerActions(
  act({ id: 'merge.previous', text: () => tr('Previous Difference', '上一处差异'), icon: 'up', shortcut: { mac: 'Shift+F7', win: 'Shift+F7' } }, (c) => c.canStep(-1), (c) => c.step(-1)),
  act({ id: 'merge.next', text: () => tr('Next Difference', '下一处差异'), icon: 'down', shortcut: { mac: 'F7', win: 'F7' } }, (c) => c.canStep(1), (c) => c.step(1)),
  act({ id: 'merge.applyLeft', text: () => tr('Left', '左侧'), description: () => tr('Apply Non-Conflicting Changes from the Left Side', '应用左侧的无冲突变更'), icon: 'applyNotConflictsLeft' }, (c) => c.canApplyAll('left'), (c) => c.applyAll('left')),
  act({ id: 'merge.applyAll', text: () => tr('All', '全部'), description: () => tr('Apply All Non-Conflicting Changes', '应用全部无冲突变更'), icon: 'applyNotConflicts' }, (c) => c.canApplyAll('base'), (c) => c.applyAll('base')),
  act({ id: 'merge.applyRight', text: () => tr('Right', '右侧'), description: () => tr('Apply Non-Conflicting Changes from the Right Side', '应用右侧的无冲突变更'), icon: 'applyNotConflictsRight' }, (c) => c.canApplyAll('right'), (c) => c.applyAll('right')),
  act({ id: 'merge.magic', text: () => tr('Resolve Simple Conflicts', '解决简单冲突'), icon: 'magicResolveToolbar' }, (c) => c.canMagic(), (c) => c.magic()),
  act({ id: 'merge.acceptLeft', text: () => tr('Accept Left Side', '接受左侧'), icon: 'acceptFromLeft', shortcut: { mac: 'Ctrl+Mod+Right', win: 'Ctrl+Alt+R' } }, (c) => c.canSelected('accept:left'), (c) => c.selected('accept:left')),
  act({ id: 'merge.acceptRight', text: () => tr('Accept Right Side', '接受右侧'), icon: 'acceptFromRight', shortcut: { mac: 'Ctrl+Mod+Left', win: 'Ctrl+Alt+A' } }, (c) => c.canSelected('accept:right'), (c) => c.selected('accept:right')),
  act({ id: 'merge.resolveLeft', text: () => tr('Resolve using Left', '使用左侧解决') }, (c) => c.canSelected('resolve:left'), (c) => c.selected('resolve:left')),
  act({ id: 'merge.resolveRight', text: () => tr('Resolve using Right', '使用右侧解决') }, (c) => c.canSelected('resolve:right'), (c) => c.selected('resolve:right')),
  act({ id: 'merge.auto', text: () => tr('Resolve Automatically', '自动解决'), icon: 'magicResolve' }, (c) => c.canSelected('auto'), (c) => c.selected('auto')),
  act({ id: 'merge.ignore', text: () => tr('Ignore', '忽略'), icon: 'ignoreChange' }, (c) => c.canSelected('ignore'), (c) => c.selected('ignore')),
  act({ id: 'merge.undo', text: () => tr('Undo', '撤销'), shortcut: { mac: 'Mod+Z', win: 'Ctrl+Z' } }, (c) => !inField() && c.canUndo(), (c) => c.undo()),
  act({ id: 'merge.redo', text: () => tr('Redo', '重做'), shortcut: { mac: 'Mod+Shift+Z', win: 'Ctrl+Shift+Z' } }, (c) => !inField() && c.canRedo(), (c) => c.redo()),
  act({ id: 'merge.switchPane', text: () => tr('Switch Side', '切换到另一栏'), shortcut: { mac: 'Ctrl+Shift+Tab', win: 'Ctrl+Shift+Tab' } }, () => true, (c) => c.switchPane()),
  act({ id: 'merge.settings', text: () => tr('Show Diff Settings Popup', '显示差异设置'), icon: 'settings', shortcut: { mac: 'Mod+Shift+D', win: 'Ctrl+Shift+D' } }, () => true, (c) => c.showSettings()),
);
