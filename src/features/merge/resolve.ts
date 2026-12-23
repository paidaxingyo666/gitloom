/** 冲突处理的入口：列出冲突、打开对话框，仍有剩余时提醒。 */
import { rpc } from '@/api/client';
import type { FileId, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { openDialog } from '@/state/dialogs';
import { notify, notifyError, removeNotification } from '@/state/notifications';
import { reloadRepos, useProject } from '@/state/project';
import { type Labels, mergeConflict } from './conflict';
import { ConflictsDialog } from './ConflictsDialog';

const KEY = 'merge.unresolved';
interface Running {
  key: string;
  result: Promise<boolean>;
}
let running: Running | null = null;

export interface ResolveOptions {
  reversed?: boolean;
  file?: FileId;
  labels?: Labels;
}

/** 已有窗口时不叠加：相同的请求等待同一结果，不同的等前一个关闭后再开始。窗口已关、只剩收尾时，相同的请求也重新打开。 */
function enqueue(roots: Root[] | undefined, opts: ResolveOptions, title: string): Promise<boolean> {
  // 在别的项目里查不到这些冲突，会误当成已解决。
  const project = useProject.getState().project?.id ?? '';
  const key = JSON.stringify([project, roots, opts]);
  if (running?.key === key) return running.result;
  const closed = () => void (mine.key = '');
  const start = () => run(project, roots, opts, title, closed);
  const mine: Running = { key, result: running ? running.result.then(start) : start() };
  running = mine;
  void mine.result.then(() => running === mine && (running = null));
  return mine.result;
}

export const resolveConflicts = (roots?: Root[], opts: ResolveOptions = {}) => enqueue(roots, opts, tr('Conflicts Were Not Resolved', '冲突未解决'));

async function run(project: string, roots: Root[] | undefined, opts: ResolveOptions, title: string, closed: () => void): Promise<boolean> {
  const list = () => rpc('conflict.list', { project, roots, reversed: opts.reversed });
  try {
    if (opts.file) await mergeConflict(opts.file, opts.reversed, opts.labels);
    else {
      const files = await list();
      if (files.length) await openDialog(ConflictsDialog, { files, roots, reversed: opts.reversed, labels: opts.labels });
    }
    closed();
    const left = await list();
    void reloadRepos().catch(() => {});
    if (!left.length) removeNotification(KEY);
    // 由其他操作发起时，剩余冲突由那个操作提示；直接打开单个文件不提醒。
    else if (!roots && !opts.file) remind(opts, title);
    return !left.length;
  } catch (e) {
    notifyError(tr('Cannot Load Conflicts', '无法载入冲突'), e);
    return false;
  }
}

function remind(opts: ResolveOptions, title: string) {
  notify({
    type: 'warning',
    key: KEY,
    title,
    content: tr('There are pending unresolved conflicts.', '仍有未解决的冲突。'),
    actions: [
      {
        text: tr('Resolve…', '解决…'),
        keepOpen: true,
        run: () => void enqueue(undefined, opts, tr('Pending Unresolved conflicts', '仍有未解决的冲突')),
      },
    ],
  });
}
