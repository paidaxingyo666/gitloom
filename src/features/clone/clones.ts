/** 进行中与失败的克隆；欢迎页把它们显示在项目列表顶部。 */
import { create } from 'zustand';
import { rpc, toRpcError } from '@/api/client';
import type { Settings } from '@/api/contract';
import { joinPath } from '@/app/paths';
import { openProjectPath } from '@/app/projects';
import { tr } from '@/i18n';
import { notify } from '@/state/notifications';
import { getSettings, setUiState } from '@/state/settings';
import { cancelTask, runTask } from '@/state/tasks';
import { confirm } from '@/ui';
import { withoutPassword } from './url';

export interface CloneRequest {
  url: string;
  parentDir: string;
  directoryName: string;
  depth?: number;
}

export interface CloneJob extends CloneRequest {
  id: string;
  path: string;
  state: 'running' | 'failed';
  error?: string;
}

export const useClones = create<{ jobs: CloneJob[] }>(() => ({ jobs: [] }));

const HISTORY = 'clone.urls';
const PARENT = 'clone.parentDir';
export const cloneHistory = (ui: Settings['ui']) => (ui[HISTORY] as string[] | undefined) ?? [];
export const cloneParent = (ui: Settings['ui']) => (ui[PARENT] as string | undefined) ?? '';

const drop = (id: string) => useClones.setState((s) => ({ jobs: s.jobs.filter((j) => j.id !== id) }));
export const removeClone = drop;

/** 去掉过程输出，只留原因。 */
export function failureText(message: string): string {
  return message
    .split(/\r?\n/)
    .filter((l) => l.trim() && !/^(Cloning into|remote:|submodule)/i.test(l.trim()))
    .map((l) => l.replace(/^(error|fatal):\s*/i, ''))
    .join('\n');
}

export async function startClone(r: CloneRequest) {
  const { ui } = getSettings();
  const shown = withoutPassword(r.url);
  setUiState(HISTORY, [shown, ...cloneHistory(ui).filter((u) => u !== shown)].slice(0, 20));
  setUiState(PARENT, r.parentDir);
  const path = joinPath(r.parentDir, r.directoryName);
  try {
    const done = await runTask(tr(`Cloning source repository ${shown}`, `正在克隆仓库 ${shown}`), async (taskId) => {
      useClones.setState((s) => ({ jobs: [{ ...r, id: taskId, path, state: 'running' }, ...s.jobs.filter((j) => j.path !== path)] }));
      try {
        const result = await rpc('project.clone', { ...r, recurseSubmodules: true, taskId });
        drop(taskId);
        return result;
      } catch (e) {
        const err = toRpcError(e);
        if (err.canceled) drop(taskId);
        else useClones.setState((s) => ({ jobs: s.jobs.map((j) => (j.id === taskId ? { ...j, state: 'failed', error: describe(e, path) } : j)) }));
        throw e;
      }
    });
    await openProjectPath(done.path);
  } catch (e) {
    if (!toRpcError(e).canceled) notify({ type: 'error', title: tr('Clone failed', '克隆失败'), content: describe(e, path), key: `clone:${path}`, actions: [{ text: tr('Retry', '重试'), run: () => startClone(r) }] });
  }
}

function describe(e: unknown, path: string): string {
  const err = toRpcError(e);
  if (err.code === 'directoryNotEmpty') return tr(`The directory ${path} already exists and is not empty`, `目录 ${path} 已存在且不为空`);
  if (err.code === 'cannotCreateDirectory') return tr('Unable to create destination directory', '无法创建目标目录');
  return failureText(err.message) || err.message;
}

export async function cancelClone(job: CloneJob) {
  const ok = await confirm({
    title: tr('Cancel Cloning', '取消克隆'),
    message: tr(`Cancel cloning of ${job.directoryName}? Downloaded files will be removed.`, `要取消克隆 ${job.directoryName} 吗？已下载的文件会被删除。`),
    okText: tr('Cancel Cloning', '取消克隆'),
    cancelText: tr('Continue Cloning', '继续克隆'),
  });
  if (ok && useClones.getState().jobs.some((j) => j.id === job.id)) cancelTask(job.id);
}
