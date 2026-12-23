/** 正在显示的差异面板。快捷键与动作作用于焦点所在（或最近使用）的那一个。 */
import type { DiffFile, DiffRequest } from '@/services';
import { refreshActions } from '@/ui';
import type { FileInfo } from './FileDiff';
import type { ViewSettings } from './settings';
import type { ViewerApi } from './viewer';

export type Dir = 1 | -1;

export interface DiffController {
  request: DiffRequest;
  index: number;
  file: DiffFile | null;
  info: FileInfo | null;
  api: ViewerApi | null;
  view: ViewSettings;
  patch(p: Partial<ViewSettings>): void;
  /** 下一处 / 上一处差异；到边界时先提示，再按一次才换文件。 */
  canStep(dir: Dir): boolean;
  step(dir: Dir): void;
  canStepFile(dir: Dir): boolean;
  stepFile(dir: Dir): void;
  chooseFile(): void;
  showSettings(): void;
  editSource(): void;
  annotated: Record<'left' | 'right', boolean>;
  annotate(side: 'left' | 'right'): void;
  /** 正在使用的模式。 */
  combined: boolean;
  swap?(): void;
  /** 换到标签页或独立窗口显示；内嵌预览没有。 */
  moveTo?(to: 'tab' | 'window'): void;
  /** All-in-One：折叠或展开当前文件。 */
  toggleBlock?(): void;
}

const live = new Map<HTMLElement, () => DiffController | null>();
let recent: HTMLElement | null = null;

export function registerController(el: HTMLElement, get: () => DiffController | null): () => void {
  live.set(el, get);
  const touch = () => {
    if (recent === el) return;
    recent = el;
    refreshActions();
  };
  el.addEventListener('focusin', touch);
  el.addEventListener('pointerdown', touch, true);
  refreshActions();
  return () => {
    live.delete(el);
    el.removeEventListener('focusin', touch);
    el.removeEventListener('pointerdown', touch, true);
    if (recent === el) recent = null;
    refreshActions();
  };
}

const visible = (el: HTMLElement) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';

export function activeDiff(): DiffController | null {
  const focused = document.activeElement?.closest<HTMLElement>('[data-diff]');
  if (focused) return live.get(focused)?.() ?? null;
  if (recent && visible(recent)) return live.get(recent)?.() ?? null;
  const shown = [...live.keys()].filter(visible);
  return shown.length === 1 ? live.get(shown[0])!() : null;
}
