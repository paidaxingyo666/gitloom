import { create } from 'zustand';
import { on, rpc } from '@/api/client';
import type { ConsoleLine } from '@/api/contract';
import { baseName } from '@/app/paths';
import { getRepo } from '@/state/project';
import { appendLines } from './format';
import type { Entry } from './format';

const LIMIT = 5000;

interface State {
  entries: Entry[];
  /** 只显示该仓库；null 为全部。 */
  root: string | null;
  softWrap: boolean;
}

export const useConsole = create<State>(() => ({ entries: [], root: null, softWrap: false }));

let queue: ConsoleLine[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;

function flush() {
  timer = undefined;
  const lines = queue;
  queue = [];
  const s = useConsole.getState();
  useConsole.setState({ entries: appendLines(s.entries, lines, (r) => getRepo(r)?.name ?? baseName(r), LIMIT).list });
}

/** 应用启动即开始收集，这样打开控制台前执行的命令也能看到。 */
export function initConsole() {
  // 先订阅再取历史，中间产生的行靠 seq 去重。
  on('console', (l) => {
    queue.push(l);
    timer ??= setTimeout(flush, 100);
  });
  void rpc('app.console', {}).then((lines) => {
    queue = [...lines, ...queue];
    timer ??= setTimeout(flush, 0);
  }, () => {});
}

export async function clearConsole() {
  queue = [];
  useConsole.setState({ entries: [] });
  await rpc('app.clearConsole', {});
}
