/**
 * 查看器设置。全局设置是缺省值；差异标签页（default）直接改全局设置，
 * 其余位置（提交预览、日志、文件历史……）的改动只覆盖该位置，互不影响。
 */
import { useMemo } from 'react';
import { create } from 'zustand';
import type { DiffSettings, HighlightPolicy, IgnorePolicy } from '@/api/contract';
import { tr } from '@/i18n';
import type { DiffRequest } from '@/services';
import { notifyError } from '@/state/notifications';
import { getSettings, patchSettings, setUiState, useSettingsStore } from '@/state/settings';

export type DiffPlace = NonNullable<DiffRequest['place']>;

export interface ViewSettings {
  viewer: 'side' | 'unified';
  ignorePolicy: IgnorePolicy;
  highlightPolicy: HighlightPolicy;
  showWhitespaces: boolean;
  showLineNumbers: boolean;
  showIndentGuides: boolean;
  softWraps: boolean;
  /** 折叠未变更片段。 */
  collapseUnchanged: boolean;
  /** 只读锁，只在内嵌预览中起作用。 */
  readOnlyLock: boolean;
  // 以下各位置共用。
  /** -1 表示关闭折叠功能。 */
  contextLines: number;
  alignChanges: boolean;
  goToNextFile: boolean;
  /** 只在本次运行中有效。 */
  syncScroll: boolean;
}

/** IDEA 中各位置与缺省不同的初始值。 */
const PLACE_DEFAULTS: Partial<Record<DiffPlace, Partial<ViewSettings>>> = {
  commit: { viewer: 'unified', showLineNumbers: false, collapseUnchanged: true },
  log: { collapseUnchanged: true },
  history: { viewer: 'unified', collapseUnchanged: true },
};
const SHARED: readonly (keyof ViewSettings)[] = ['contextLines', 'alignChanges', 'goToNextFile'];

const NO_FOLDING = 'diff.foldingDisabled';
const uiKey = (place: DiffPlace) => `diff.place.${place}`;

/** 不写盘的状态：“不高亮”和同步滚动。 */
const useSession = create<{ syncScroll?: boolean; noHighlight: Partial<Record<DiffPlace, boolean>> }>(() => ({ noHighlight: {} }));

function resolve(place: DiffPlace, d: DiffSettings, ui: Record<string, any>, session: ReturnType<typeof useSession.getState>): ViewSettings {
  const base: ViewSettings = {
    viewer: d.viewer,
    ignorePolicy: d.ignorePolicy,
    highlightPolicy: d.highlightPolicy,
    showWhitespaces: d.showWhitespaces,
    showLineNumbers: d.showLineNumbers,
    showIndentGuides: false,
    softWraps: d.softWraps,
    collapseUnchanged: d.collapseUnchanged,
    readOnlyLock: true,
    contextLines: ui[NO_FOLDING] ? -1 : d.contextLines,
    alignChanges: d.alignChanges,
    goToNextFile: d.goToNextFile,
    syncScroll: session.syncScroll ?? d.syncScroll,
    ...PLACE_DEFAULTS[place],
    ...ui[uiKey(place)],
  };
  if (session.noHighlight[place]) base.highlightPolicy = 'none';
  return base;
}

export function useViewSettings(place: DiffPlace): ViewSettings {
  const d = useSettingsStore((s) => s.settings!.diff);
  const own = useSettingsStore((s) => s.settings!.ui[uiKey(place)]);
  const noFolding = useSettingsStore((s) => s.settings!.ui[NO_FOLDING]);
  const session = useSession();
  return useMemo(() => resolve(place, d, { [uiKey(place)]: own, [NO_FOLDING]: noFolding }, session), [place, d, own, noFolding, session]);
}

export const getViewSettings = (place: DiffPlace): ViewSettings => resolve(place, getSettings().diff, getSettings().ui, useSession.getState());

export function patchView(place: DiffPlace, patch: Partial<ViewSettings>) {
  const { syncScroll, ...rest } = patch;
  if (syncScroll !== undefined) useSession.setState({ syncScroll });
  if (rest.highlightPolicy) {
    const none = rest.highlightPolicy === 'none';
    useSession.setState((s) => ({ noHighlight: { ...s.noHighlight, [place]: none } }));
    if (none) delete rest.highlightPolicy;
  }
  if (rest.contextLines !== undefined) {
    setUiState(NO_FOLDING, rest.contextLines < 0 || undefined);
    // 后端只接受非负数，“关闭”单独记录。
    if (rest.contextLines < 0) delete rest.contextLines;
  }
  const global: Partial<DiffSettings> = {};
  const own: Partial<ViewSettings> = {};
  for (const [k, v] of Object.entries(rest)) {
    const key = k as keyof ViewSettings;
    // 缩进参考线与只读锁没有对应的全局设置项。
    const isGlobal = SHARED.includes(key) || (place === 'default' && key !== 'showIndentGuides' && key !== 'readOnlyLock');
    (isGlobal ? global : own)[key as never] = v as never;
  }
  if (Object.keys(own).length) setUiState(uiKey(place), { ...getSettings().ui[uiKey(place)], ...own });
  if (Object.keys(global).length) patchSettings({ diff: global }).catch((e) => notifyError(tr('Cannot Save Settings', '无法保存设置'), e));
}

/** 内嵌预览的位置：调用方没有说明时按请求推断。 */
export function placeOf(r: DiffRequest | null): DiffPlace {
  if (!r) return 'default';
  if (r.place) return r.place;
  if (r.files[r.index]?.local) return 'commit';
  const m = /^(commit|log|history|shelf)\b/.exec(r.key);
  return (m?.[1] as DiffPlace) ?? 'default';
}

export const IGNORE_POLICIES: readonly { value: IgnorePolicy; text: () => string }[] = [
  { value: 'default', text: () => tr('Do not ignore', '不忽略') },
  { value: 'trim', text: () => tr('Trim whitespaces', '忽略行首尾空白') },
  { value: 'ignoreWhitespace', text: () => tr('Ignore whitespaces', '忽略空白') },
  { value: 'ignoreWhitespaceEmptyLines', text: () => tr('Ignore whitespaces and empty lines', '忽略空白与空行') },
];

export const HIGHLIGHT_POLICIES: readonly { value: HighlightPolicy; text: () => string }[] = [
  { value: 'lines', text: () => tr('Highlight lines', '按行高亮') },
  { value: 'words', text: () => tr('Highlight words', '按词高亮') },
  { value: 'split', text: () => tr('Highlight split changes', '高亮拆分的变更') },
  { value: 'chars', text: () => tr('Highlight characters', '按字符高亮') },
  { value: 'none', text: () => tr('Do not highlight', '不高亮') },
];

export const CONTEXT_CHOICES = [1, 2, 4, 8, -1];
