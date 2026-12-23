/** 注解的显示与计算选项：全局生效，保存在 settings.ui。 */
import { getSettings, patchSettings, setUiState } from '@/state/settings';
import { DEFAULT_OPTIONS } from './annotateModel';
import type { AnnotateOptions } from './annotateModel';

const KEY = 'annotate.options';

export function annotateOptions(): AnnotateOptions {
  const saved = getSettings().ui[KEY] as Partial<AnnotateOptions> | undefined;
  return saved ? { ...DEFAULT_OPTIONS, ...saved, columns: { ...DEFAULT_OPTIONS.columns, ...saved.columns } } : DEFAULT_OPTIONS;
}

export function setAnnotateOptions(patch: Partial<AnnotateOptions>) {
  setUiState(KEY, { ...annotateOptions(), ...patch });
}

/** 与日志、文件历史共用“显示提交时间”。 */
export const showCommitTime = () => getSettings().log.showCommitTimestamp;
export const setShowCommitTime = (v: boolean) => patchSettings({ log: { showCommitTimestamp: v } });
