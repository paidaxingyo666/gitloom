/** 改写历史后的“撤销”通知：仓库再次变化时自动失效。 */
import { rpc, toRpcError } from '@/api/client';
import type { UndoToken } from '@/api/contract';
import { tr } from '@/i18n';
import { notify, notifyError, removeNotification } from '@/state/notifications';
import type { NotificationAction } from '@/state/notifications';
import { runTask } from '@/state/tasks';
import { exclusive, reportRestore } from './common';

export interface UndoTexts {
  progress: string;
  /** 不允许撤销时的标题。 */
  impossible: string;
  failed: string;
  /** 撤销成功的提示；缺省不提示。 */
  done?: string;
}

/** 已提供撤销入口的通知，key → 凭据。 */
const offered = new Map<string, UndoToken>();
const undoKey = (root: string) => `rewrite.undo:${root}`;

export function notifyWithUndo(o: { title: string; content?: string; undo?: UndoToken; texts: UndoTexts; actions?: NotificationAction[] }) {
  if (!o.undo) {
    notify({ title: o.title, content: o.content, actions: o.actions });
    return;
  }
  const token = o.undo;
  const key = undoKey(token.root);
  offered.set(key, token);
  notify({ key, title: o.title, content: o.content, sticky: true, actions: [{ text: tr('Undo', '撤销'), run: async () => void (await undoRewrite(token, o.texts)) }, ...(o.actions ?? [])] });
}

export async function undoRewrite(token: UndoToken, texts: UndoTexts): Promise<boolean> {
  offered.delete(undoKey(token.root));
  try {
    const r = await exclusive([token.root], () => runTask(texts.progress, (taskId) => rpc('rewrite.undo', { token, taskId })));
    if (!r) return false;
    if (r.kind !== 'success') {
      notify({ type: 'error', title: texts.failed, content: r.kind === 'error' ? r.message : 'files' in r ? r.files.join('\n') : undefined });
      return false;
    }
    if (texts.done) notify({ title: texts.done });
    await reportRestore('undo', '撤销', r.restoreConflicts);
    return true;
  } catch (e) {
    const err = toRpcError(e);
    if (err.code === 'headMoved') notify({ type: 'error', title: texts.impossible, content: tr('Repository has already been changed', '仓库已被更改') });
    else if (err.code === 'pushedToProtected') {
      const b = err.details?.protectedBranch ?? '';
      notify({ type: 'error', title: texts.impossible, content: tr(`Commits from current branch have already been pushed to protected branch ${b}`, `当前分支的提交已推送到受保护分支 ${b}`) });
    } else notifyError(texts.failed, e);
    return false;
  }
}

/** HEAD 离开改写后的位置，撤销就不再可能，相应通知随之消失。 */
export function expireUndo(root: string, head: string | null) {
  const key = undoKey(root);
  const token = offered.get(key);
  if (!token || token.after === head) return;
  offered.delete(key);
  removeNotification(key);
}
