/**
 * 外壳插槽：外壳只负责摆放，内容由各功能在自己的 register.ts 里登记。
 * `registerSlot('logTab', LogView)`；未登记的插槽显示空状态或不显示。
 */
import type { ComponentType } from 'react';
import { create } from 'zustand';

export type SlotName =
  /** 提交工具窗口的 “Commit” 标签内容。 */
  | 'commitToolWindow'
  /** 提交工具窗口的 “Shelf” / “Stash” 标签内容；登记后才出现对应标签。 */
  | 'shelfTab'
  | 'stashTab'
  /** 只读文件树工具窗口；登记后左侧条带才出现按钮。 */
  | 'filesToolWindow'
  /** Git 工具窗口固定的 “Log” 标签。 */
  | 'logTab'
  /** 主工具栏的分支控件。 */
  | 'branchWidget'
  /** 主工具栏上合并/变基进行中的按钮组；未登记时用外壳按动作表生成的默认实现。 */
  | 'operationWidget'
  /** Git 工具窗口固定的 “Console” 标签。 */
  | 'consoleTab'
  | 'notificationsToolWindow'
  | 'welcomeScreen'
  /** 挂在窗口根部、无固定位置的内容（气泡、弹框调度器等）。 */
  | 'overlay';

const useSlots = create<{ map: Partial<Record<SlotName, ComponentType>> }>(() => ({ map: {} }));

export function registerSlot(name: SlotName, component: ComponentType<any>): () => void {
  useSlots.setState((s) => ({ map: { ...s.map, [name]: component } }));
  return () => useSlots.setState((s) => (s.map[name] === component ? { map: { ...s.map, [name]: undefined } } : s));
}

export const useSlot = (name: SlotName): ComponentType | undefined => useSlots((s) => s.map[name]);
export const hasSlot = (name: SlotName) => !!useSlots.getState().map[name];

/** “Shelf” / “Stash” 标签是否该出现由功能决定（例如没有搁置时隐藏）；缺省为显示。 */
export const useCommitTabs = create<{ shelf: boolean; stash: boolean }>(() => ({ shelf: true, stash: true }));
export const setCommitTabVisible = (tab: 'shelf' | 'stash', visible: boolean) => {
  if (useCommitTabs.getState()[tab] !== visible) useCommitTabs.setState({ [tab]: visible });
};
