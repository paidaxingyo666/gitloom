/** 后台任务：状态栏进度与取消。 */
import { create } from 'zustand';
import { on, rpc } from '@/api/client';

export interface Task {
  id: string;
  title: string;
  text: string;
  /** 0..1；null 表示进度未知。 */
  fraction: number | null;
  cancellable: boolean;
  canceling: boolean;
}

export const useTasks = create<{ tasks: Task[] }>(() => ({ tasks: [] }));

const update = (id: string, p: Partial<Task>) => useTasks.setState((s) => ({ tasks: s.tasks.map((t) => (t.id === id ? { ...t, ...p } : t)) }));

let seq = 0;

/**
 * 运行一个带进度的任务。把 taskId 传给 rpc 的参数即可获得进度与取消能力：
 * `runTask(tr('Fetching…', '正在获取…'), (taskId) => rpc('sync.fetch', { roots, taskId }))`
 */
export async function runTask<T>(title: string, fn: (taskId: string) => Promise<T>, opts: { cancellable?: boolean } = {}): Promise<T> {
  const id = `task-${Date.now().toString(36)}-${++seq}`;
  useTasks.setState((s) => ({ tasks: [...s.tasks, { id, title, text: '', fraction: null, cancellable: opts.cancellable ?? true, canceling: false }] }));
  try {
    return await fn(id);
  } finally {
    useTasks.setState((s) => ({ tasks: s.tasks.filter((t) => t.id !== id) }));
  }
}

export function cancelTask(id: string) {
  update(id, { canceling: true });
  void rpc('app.cancelTask', { taskId: id });
}

export function initTasks() {
  on('task.progress', (p) => update(p.taskId, { text: p.text, fraction: p.fraction }));
}
