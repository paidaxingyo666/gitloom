/** 推送结果的文案与归类，对应 IDEA 的 GitPushResultNotification / GroupedPushResult。纯函数。 */
import type { PushResult, PushTarget, UpdateResult } from '@/api/contract';
import { plural, tr } from '@/i18n';
import type { NotificationType } from '@/state/notifications';
import type { UpdateStatus } from '../updateTexts';

export const targetName = (t: PushTarget) => `${t.remote}/${t.branch}`;
export const sourceName = (s: string) => (/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(s) ? s.slice(0, 8) : s);

export type PushKind = 'success' | 'rejected' | 'error' | 'notPushed';
export function kindOf(r: PushResult): PushKind {
  switch (r.status) {
    case 'success': case 'newBranch': case 'upToDate': case 'forced': return 'success';
    case 'rejectedNoFf': case 'rejectedStale': case 'rejectedOther': return 'rejected';
    case 'error': return 'error';
    case 'notPushed': return 'notPushed';
  }
}

export interface PushOutcome {
  results: PushResult[];
  /** 被拒后自动更新期间收到的提交。 */
  received: UpdateResult['updated'];
  /** 最后一次自动更新没能让推送继续时的原因。 */
  updateStatus?: UpdateStatus;
  output: string;
}

const shortTag = (t: string) => t.replace(/^refs\/tags\//, '');

export function describe(r: PushResult, updateStatus?: UpdateStatus): string {
  const target = targetName(r.target);
  const source = sourceName(r.source);
  const { remote } = r.target;
  const tags = r.pushedTags.map(shortTag);
  const n = r.commits;
  const tag = tags.length === 1 ? tr(`, and tag ${tags[0]} to ${remote}`, `，并推送标签 ${tags[0]} 到 ${remote}`) : tags.length ? tr(`, and ${tags.length} tags to ${remote}`, `，并推送 ${tags.length} 个标签到 ${remote}`) : '';
  switch (r.status) {
    case 'success': return tr(`Pushed ${n} ${plural(n, 'commit', 'commits')} to ${target}`, `已推送 ${n} 个提交到 ${target}`) + tag;
    case 'newBranch': return tr(`Pushed ${source} to new branch ${target}`, `已将 ${source} 推送到新分支 ${target}`) + tag;
    case 'upToDate':
      if (tags.length === 1) return tr(`Pushed tag ${tags[0]} to ${remote}`, `已推送标签 ${tags[0]} 到 ${remote}`);
      if (tags.length) return tr(`Pushed ${tags.length} tags to ${remote}`, `已推送 ${tags.length} 个标签到 ${remote}`);
      return tr('Everything is up to date', '一切都是最新的');
    case 'forced': return tr(`Force pushed ${source} to ${target}`, `已将 ${source} 强制推送到 ${target}`) + tag;
    case 'rejectedNoFf':
      switch (updateStatus) {
        case 'canceled': return tr('Push was rejected, and update was canceled', '推送被拒绝，更新已取消');
        case 'error': case 'notReady': return tr('Push was rejected, and update failed with an error', '推送被拒绝，更新出错');
        case 'resolved': return tr('Push was canceled, because there were conflicts during the update.\nCheck that conflicts were resolved correctly, and invoke push again.', '更新过程中出现过冲突，推送已取消。\n请确认冲突解决无误，然后再次推送。');
        case 'incomplete': return tr('Push was canceled, because not all conflicts were resolved during the update.\nResolve the conflicts and try pushing again', '更新过程中的冲突没有全部解决，推送已取消。\n请解决冲突后再次推送');
        default: return tr(`Push to ${target} was rejected`, `推送到 ${target} 被拒绝`);
      }
    case 'rejectedStale': return tr(`Force-with-lease push ${source} to ${target} was rejected`, `将 ${source} 以 force-with-lease 推送到 ${target} 被拒绝`);
    case 'rejectedOther': return withMessage(tr(`Push ${source} to ${target} was rejected by the remote`, `将 ${source} 推送到 ${target} 被远程拒绝`), r.message);
    case 'error': return r.message?.trim() || tr('Push failed', '推送失败');
    case 'notPushed': return tr('Not pushed', '未推送');
  }
}

const withMessage = (text: string, m?: string) => (m?.trim() ? `${text}\n${m.trim()}` : text);

export interface PushSummary {
  type: NotificationType;
  title: string;
  content: string;
}

/** 成功的在前；repoLabel 在多仓库项目中返回仓库名。 */
export function summarize(o: PushOutcome, repoLabel: (root: string) => string | null): PushSummary | null {
  const count = { success: 0, rejected: 0, error: 0, notPushed: 0 };
  for (const r of o.results) count[kindOf(r)]++;
  // 全部未推送只会出现在用户取消时，无需提示。
  if (!count.success && !count.rejected && !count.error) return null;
  const order: PushKind[] = ['success', 'rejected', 'error', 'notPushed'];
  const sorted = [...o.results].sort((a, b) => order.indexOf(kindOf(a)) - order.indexOf(kindOf(b)));
  const lines = sorted.map((r) => {
    const label = repoLabel(r.root);
    const text = describe(r, o.updateStatus);
    return label === null ? text : `${label}: ${text}`;
  });
  const n = o.received.reduce((s, u) => s + u.commits, 0);
  const received = n ? tr(`${n} ${plural(n, 'commit', 'commits')} received during the push operation`, `推送过程中收到 ${n} 个提交`) : '';
  const body = (list: string[]) => [...list, received].filter(Boolean).join('\n');
  const single = o.results.length === 1 && repoLabel(o.results[0].root) === null;

  if (count.error)
    return { type: 'error', title: count.success || count.rejected ? tr('Push partially failed', '部分推送失败') : tr('Push failed', '推送失败'), content: body(lines) };
  if (count.rejected)
    return { type: 'warning', title: count.success ? tr('Push partially rejected', '部分推送被拒绝') : tr('Push rejected', '推送被拒绝'), content: body(lines) };
  if (single) return { type: 'info', title: lines[0], content: body([]) };
  return { type: 'info', title: tr('Push successful', '推送成功'), content: body(lines) };
}

export interface RemoteLink {
  text: string;
  url: string;
}

/** 从 `remote:` 行里找出创建或查看合并请求的网址；只接受 http(s)，其余内容一概忽略。 */
export function remoteLinks(output: string): RemoteLink[] {
  const out: RemoteLink[] = [];
  let hint = '';
  for (const raw of output.split(/\r?\n|\r/)) {
    const m = /^remote:\s?(.*)$/.exec(raw);
    if (!m) continue;
    const line = m[1].trim();
    const url = /https?:\/\/[^\s<>"'`]+/.exec(line)?.[0];
    if (!url) {
      if (line) hint = line;
      continue;
    }
    const about = `${hint} ${line}`;
    const mr = /merge[ _-]?request/i.test(about);
    if ((mr || /pull[ _-]?request|\/pull\//i.test(about)) && !out.some((l) => l.url === url)) {
      const create = /creat|new|visiting|compare/i.test(about);
      out.push({
        url,
        text: mr
          ? create ? tr('Create Merge Request', '创建合并请求') : tr('View Merge Request', '查看合并请求')
          : create ? tr('Create Pull Request', '创建拉取请求') : tr('View Pull Request', '查看拉取请求'),
      });
    }
    hint = '';
  }
  return out.slice(0, 2);
}
