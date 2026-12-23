/** 同步功能共用的小工具：仓库名、日期、错误文字、通知动作。 */
import { rpc } from '@/api/client';
import type { RepoInfo, Root, RootError } from '@/api/contract';
import { rootErrorMessage } from '@/api/errorMessage';
import { guardAction, hasService } from '@/app/serviceUtil';
import { lang, tr } from '@/i18n';
import { services } from '@/services';
import { openGitTab, useLayout } from '@/state/layout';
import type { NotificationAction } from '@/state/notifications';
import { useProject } from '@/state/project';

export const allRepos = (): RepoInfo[] => useProject.getState().repos;
export const isMulti = (): boolean => allRepos().length > 1;
export const repoName = (root: Root): string => allRepos().find((r) => r.root === root)?.name ?? root;
export const reposOf = (roots?: Root[]): RepoInfo[] => (roots ? allRepos().filter((r) => roots.includes(r.root)) : allRepos());

/** 停在冲突处、且用户选了“不提交”的合并：从通知、菜单再次进入时也不能替用户提交。合并结束时由仓库监听清除。 */
const uncommitted = new Map<Root, string | null>();
/** 合并停在冲突处时登记用户的选择。 */
export async function rememberNoCommit(root: Root, noCommit: boolean): Promise<void> {
  if (noCommit) uncommitted.set(root, (await rpc('repo.info', { root })).head);
  else uncommitted.delete(root);
}
export const forgetNoCommit = (root: Root) => void uncommitted.delete(root);
/** 合并提交前 HEAD 不会移动；变了说明那次合并已经结束，现在的是另一次（监听可能错过中间的状态）。 */
export async function staysUncommitted(root: Root): Promise<boolean> {
  if (!uncommitted.has(root)) return false;
  if ((await rpc('repo.info', { root })).head === uncommitted.get(root)) return true;
  uncommitted.delete(root);
  return false;
}

/** 等待之后打开提交窗口：它作用于当前项目，换了项目就不能再动那里的提交消息。 */
export function openCommitIn(project: string, message?: string) {
  if (hasService('openCommit') && useProject.getState().project?.id === project) services.openCommit(message ? { message } : undefined);
}

export function formatDateTime(ms: number): string {
  return new Intl.DateTimeFormat(lang() === 'zh' ? 'zh-CN' : undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(ms);
}

export function errorText(e: RootError): string {
  if (e.reason === 'authFailed') return tr('Authorization error', '身份验证失败');
  return rootErrorMessage(e);
}

/** 多仓库项目中每条错误注明仓库。 */
export function errorLines(errors: RootError[]): string {
  return errors.map((e) => (isMulti() ? `${repoName(e.root)}: ${errorText(e)}` : errorText(e))).join('\n');
}

/** 只留下已有实现的动作，避免点了没反应。 */
export const compact = (list: (NotificationAction | false | null | undefined)[]): NotificationAction[] => list.filter((a) => !!a);

export function openConsoleAction(): NotificationAction | false {
  const tab = useLayout.getState().gitTabs.find((t) => t.id === 'console');
  return !!tab && { text: tr('Show details in console', '在控制台中查看详情'), run: () => openGitTab(tab), keepOpen: true };
}

export const resolveAction = (roots: Root[], opts?: { reversed?: boolean; text?: string }): NotificationAction | false =>
  hasService('resolveConflicts') && {
    text: opts?.text ?? tr('Resolve conflicts…', '解决冲突…'),
    run: guardAction(() => services.resolveConflicts(roots, { reversed: opts?.reversed })),
    keepOpen: true,
  };
