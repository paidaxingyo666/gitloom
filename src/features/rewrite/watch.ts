/**
 * 监听仓库状态变化，处理在本应用流程之外发生的事：用户自行提交冲突结果、用命令行继续或中止操作、
 * 改写之后又有新提交等。
 */
import { rpc } from '@/api/client';
import type { PendingSavedChanges, RepoInfo } from '@/api/contract';
import { tr } from '@/i18n';
import { notify, notifyError, removeNotification } from '@/state/notifications';
import { getRepo, useProject } from '@/state/project';
import { clearOp, compact, exclusive, isBusy, OP_ZH, opOfState, restoreSaved, viewSaved } from './common';
import type { Op } from './common';
import { forgetNoCommit } from '../sync/common';
import { savedChangesSettled } from '../sync/savedChanges';
import { offerAutosquash } from './edit';
import { takePick } from './pickQueue';
import { forgetRebase } from './rebaseGroup';
import { expireUndo } from './undo';

/** 其他功能（更新项目等）可能正在自己恢复，稍等片刻仍未恢复才提示。 */
const SETTLE_MS = 1500;

export const savedKey = (root: string) => `rewrite.saved:${root}`;

function notifySaved(root: string, p: PendingSavedChanges) {
  const op = p.operation === 'rewrite' ? 'rebase' : p.operation;
  const zh = OP_ZH[op as Op] ?? '重置';
  notify({
    key: savedKey(root),
    title: tr('Restore local changes', '恢复本地更改'),
    content: tr(`Local changes were saved before ${op}`, `${zh}前已保存本地更改`),
    sticky: true,
    actions: compact([
      viewSaved(p.savedAs),
      {
        text: p.savedAs === 'stash' ? tr('Unstash', '取消贮藏') : tr('Unshelve', '取消搁置'),
        run: async () => {
          try {
            await exclusive([root], () => restoreSaved(root, op, zh));
          } catch (e) {
            notifyError(tr('Local changes were not restored', '本地更改未恢复'), e);
          }
        },
      },
    ]),
  });
}

function checkSaved(root: string) {
  setTimeout(async () => {
    const r = getRepo(root);
    if (!r || isBusy(root) || opOfState(r.state)) return;
    try {
      const all = await rpc('rewrite.savedChanges', { root });
      const saved = all[all.length - 1];
      if (!saved || isBusy(root)) return;
      // 合并已由用户提交：智能合并的后半步就是放回本地改动，无需再问。
      if (saved.operation === 'merge') await exclusive([root], () => restoreSaved(root, 'merge', '合并'));
      else notifySaved(root, saved);
    } catch (e) {
      notifyError(tr('Local changes were not restored', '本地更改未恢复'), e);
    }
  }, SETTLE_MS);
}

/** 中止或完成操作时改动通常一并放回，此时收起更新项目留下的“未恢复”通知。 */
function settleSaved(root: string) {
  setTimeout(() => {
    if (opOfState(getRepo(root)?.state)) return;
    rpc('rewrite.savedChanges', { root }).then((all) => void (all.length || savedChangesSettled(root)), () => {});
  }, SETTLE_MS);
}

function changed(now: RepoInfo, before: RepoInfo | undefined) {
  const { root } = now;
  expireUndo(root, now.head);
  if (before && before.head !== now.head) void offerAutosquash(root, now.head);
  const op = opOfState(now.state);
  // 项目没有打开时合并可能已经结束，重新打开时没有之前的状态可比。
  if (!before && op !== 'merge') forgetNoCommit(root);
  if (!before) {
    if (!op) checkSaved(root);
    return;
  }
  const was = opOfState(before.state);
  // 不是从本应用开始的变基，之前记下的说明不再适用。
  if (op === 'rebase' && was !== op && !isBusy(root)) forgetRebase(root);
  if (!was || was === op) return;
  clearOp(root);
  if (!op) settleSaved(root);
  if (was === 'merge') forgetNoCommit(root);
  if (isBusy(root)) return;
  if (was === 'rebase') forgetRebase(root);
  const waiting = takePick(root);
  if (waiting && !op && now.head !== waiting.head) {
    // 没能继续时，之前保存的本地改动仍要提示恢复。
    void waiting.resume().then(() => checkSaved(root));
    return;
  }
  if (!op) checkSaved(root);
}

export function watchRepos() {
  useProject.subscribe((s, prev) => {
    if (s.repos === prev.repos) return;
    for (const r of s.repos) {
      const before = prev.repos.find((x) => x.root === r.root);
      if (before !== r) changed(r, before);
    }
    for (const r of prev.repos) if (!s.repos.some((x) => x.root === r.root)) [clearOp(r.root), removeNotification(savedKey(r.root))];
  });
}
