/** 打开 Push 对话框的入口。 */
import type { Hash, Root } from '@/api/contract';
import { openDialog } from '@/state/dialogs';
import { activeRepo } from '@/state/project';
import { getSettings } from '@/state/settings';
import { allRepos } from '../common';
import { prohibited, pushBlocked, PushModel, specsOf } from './model';
import { PushDialog } from './PushDialog';
import { executePush, isPushing } from './run';
import type { PushRequest } from './run';

export async function openPush(o: { roots?: Root[]; upTo?: { root: Root; hash: Hash }; branch?: string; afterCommit?: boolean } = {}): Promise<void> {
  if (isPushing()) return;
  const all = allRepos();
  const repos = o.upTo
    ? all.filter((r) => r.root === o.upTo!.root)
    : o.branch
      ? all.filter((r) => (!o.roots || o.roots.includes(r.root)) && r.localBranches.some((b) => b.name === o.branch))
      : all;
  if (!repos.length) return;
  const preselected = o.upTo || o.branch ? repos.map((r) => r.root) : (o.roots ?? (getSettings().git.syncBranches ? all.map((r) => r.root) : [activeRepo()!.root]));
  const checked = repos.length === 1 ? [repos[0].root] : preselected;
  const model = new PushModel(repos, { checked, from: o.upTo?.hash ?? o.branch });
  const req = o.afterCommit && (await pushesDirectly(model)) ? directRequest(model) : await openDialog(PushDialog, { model, afterCommit: o.afterCommit });
  // 对话框关闭后推送在后台进行。
  if (req) void executePush(req);
}

/** 按设置跳过预览；目标受保护或暂时无法推送时仍然弹出对话框。 */
async function pushesDirectly(model: PushModel): Promise<boolean> {
  const { previewPushOnCommitAndPush: preview, previewPushProtectedOnly: protectedOnly } = getSettings().git;
  if (preview && !protectedOnly) return false;
  await model.start();
  const s = model.use.getState();
  return !pushBlocked(s) && !(preview && prohibited(s));
}

const directRequest = (model: PushModel): PushRequest => ({ specs: specsOf(model.use.getState()), force: false, tags: getSettings().git.pushTags, noVerify: false });
