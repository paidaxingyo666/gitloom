/** Fetch：全部仓库的全部远程，结果通知，自动获取建议，取消浅克隆。 */
import { create } from 'zustand';
import { rpc } from '@/api/client';
import type { RepoInfo, Root } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { plural, tr } from '@/i18n';
import { services } from '@/services';
import { notify, notifyError } from '@/state/notifications';
import type { NotificationAction } from '@/state/notifications';
import { getSettings, patchSettings, setUiState } from '@/state/settings';
import { runTask } from '@/state/tasks';
import { refreshActions } from '@/ui';
import { allRepos, compact, errorLines, errorText, isMulti, openConsoleAction, repoName, reposOf } from './common';

/** 正在进行的 fetch 数；动作据此禁用。 */
const useFetching = create<{ count: number }>(() => ({ count: 0 }));
export const isFetching = () => useFetching.getState().count > 0;
export const canFetch = () => !isFetching() && allRepos().some((r) => r.remotes.length > 0);

/** 供 Pull 对话框等复用：执行期间全局 Fetch 动作保持禁用。 */
export async function trackFetch<T>(fn: () => Promise<T>): Promise<T> {
  useFetching.setState((s) => ({ count: s.count + 1 }));
  refreshActions();
  try {
    return await fn();
  } finally {
    useFetching.setState((s) => ({ count: s.count - 1 }));
    refreshActions();
  }
}

export async function fetchRepos(roots?: Root[]): Promise<void> {
  const targets = reposOf(roots).filter((r) => r.remotes.length > 0).map((r) => r.root);
  if (!targets.length || isFetching()) return;
  try {
    const r = await trackFetch(() => runTask(tr('Fetching…', '正在获取…'), (taskId) => rpc('sync.fetch', { roots: targets, taskId })));
    const pruned = prunedText(r.pruned ?? []);
    if (r.errors.length && r.errors.every((e) => e.reason === 'canceled')) {
      notify({ type: 'warning', key: 'sync.fetch', title: tr('Fetch canceled', '获取已取消'), content: pruned });
      return;
    }
    if (r.errors.length) {
      const auth = r.errors.every((e) => e.reason === 'authFailed');
      notify({
        type: 'error',
        key: 'sync.fetch',
        title: auth ? tr('Fetch failed: authorization error', '获取失败：身份验证错误') : tr('Fetch failed', '获取失败'),
        content: [auth && !isMulti() ? r.errors.map(errorText).join('\n') : errorLines(r.errors), pruned].filter(Boolean).join('\n'),
        actions: compact([openConsoleAction()]),
      });
      return;
    }
    notifySuccess(pruned);
  } catch (e) {
    notifyError(tr('Fetch failed', '获取失败'), e);
  }
}

export function prunedText(pruned: { root: Root; refs: string[] }[]): string {
  return pruned
    .filter((p) => p.refs.length)
    .map((p) => {
      const names = p.refs.join(', ');
      const text = tr(`Pruned obsolete remote ${plural(p.refs.length, 'reference', 'references')}: ${names}`, `已清理过时的远程引用：${names}`);
      return isMulti() ? `${repoName(p.root)}: ${text}` : text;
    })
    .join('\n');
}

const SUGGESTED = 'sync.autoFetchSuggested';

/** 自动获取未开启时，前三次手动成功附带开启建议。 */
function notifySuccess(pruned: string) {
  const title = tr('Fetch successful', '获取成功');
  const shown = Number(getSettings().ui[SUGGESTED] ?? 0);
  if (getSettings().git.autoFetch || shown >= 3) {
    notify({ key: 'sync.fetch', title, content: pruned });
    return;
  }
  setUiState(SUGGESTED, shown + 1);
  const tip = tr('Tip: Enable automatic fetch to stay up to date with remote changes', '提示：启用自动获取，及时同步远程更改');
  const actions: NotificationAction[] = [
    { text: tr('Enable automatic fetch', '启用自动获取'), run: enableAutoFetch },
    { text: tr("Don't ask again", '不再询问'), run: () => setUiState(SUGGESTED, 3) },
  ];
  notify({ key: 'sync.fetch', title, content: [pruned, tip].filter(Boolean).join('\n'), actions, sticky: false });
}

async function enableAutoFetch() {
  try {
    await patchSettings({ git: { autoFetch: true } });
    notify({
      title: tr('Automatic fetch enabled', '已启用自动获取'),
      content: tr('Configure it in Settings | Version control | Git', '可在“设置 | 版本控制 | Git”中配置'),
      actions: hasService('openSettings') ? [{ text: tr('Configure in settings', '在设置中配置'), run: () => services.openSettings('git') }] : [],
      sticky: false,
    });
  } catch (e) {
    notifyError(tr('Could not save settings', '无法保存设置'), e);
  }
}

export const shallowRepos = (): RepoInfo[] => allRepos().filter((r) => r.shallow);

export async function unshallow(): Promise<void> {
  const failed = tr('Failed to unshallow repository', '取消浅克隆失败');
  try {
    const roots = shallowRepos().map((r) => r.root);
    const r = await trackFetch(() => runTask(tr('Fetching…', '正在获取…'), (taskId) => rpc('sync.fetch', { roots, unshallow: true, taskId })));
    if (r.errors.some((e) => e.reason !== 'canceled')) notify({ type: 'error', title: failed, content: errorLines(r.errors), actions: compact([openConsoleAction()]) });
    else if (!r.errors.length) notify({ content: tr('The repository was converted to a complete one', '仓库已转换为完整仓库') });
  } catch (e) {
    notifyError(failed, e);
  }
}
