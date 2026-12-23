import { registerActions } from '@/actions/registry';
import type { Action } from '@/actions/registry';
import { guardAction } from '@/app/serviceUtil';
import { tr } from '@/i18n';
import { provide } from '@/services';
import { allRepos } from './common';
import { canFetch, fetchRepos, isFetching, shallowRepos, unshallow } from './fetch';
import { startIncomingChecks } from './incoming';
import { openPull } from './pull';
import { openPush } from './push';
import { isPushing } from './push/run';
import { isUpdating, showUpdateResult } from './update';
import { asksBeforeUpdate, updateProject } from './updateProject';

provide({ fetch: fetchRepos, updateProject: (roots) => updateProject(roots), showUpdateResult, openPush, openPull });

/** 按住 Shift 触发“更新项目”时强制弹出选项框；动作本身拿不到事件，因此记下最近一次输入的修饰键。 */
let shift = false;
const track = (e: MouseEvent | KeyboardEvent) => void (shift = e.shiftKey);
window.addEventListener('mousedown', track, true);
window.addEventListener('mouseup', track, true);
window.addEventListener('keydown', track, true);

const hasRepos = () => allRepos().length > 0;
const busy = () => isUpdating() || isPushing() || isFetching();
const progress = () => (isPushing() ? tr('Push in progress…', '正在推送…') : isUpdating() ? tr('Update in progress…', '正在更新…') : tr('Fetch in progress…', '正在获取…'));

const actions: Action[] = [
  {
    id: 'git.push', icon: 'push', shortcut: { mac: 'Mod+Shift+K', win: 'Ctrl+Shift+K' },
    text: () => tr('Push…', '推送…'),
    description: () => (isPushing() ? progress() : ''),
    isEnabled: () => hasRepos() && !isPushing() && !isUpdating(),
    run: guardAction(() => openPush()),
  },
  {
    id: 'git.update', icon: 'update', shortcut: { mac: 'Mod+T', win: 'Ctrl+T' },
    text: () => (asksBeforeUpdate() ? tr('Update Project…', '更新项目…') : tr('Update Project', '更新项目')),
    description: () => (busy() ? progress() : ''),
    isEnabled: () => hasRepos() && !busy(),
    run: guardAction(() => updateProject(undefined, { forceDialog: shift })),
  },
  {
    id: 'git.pull',
    text: () => tr('Pull…', '拉取…'),
    isEnabled: () => hasRepos() && !isUpdating() && !isPushing(),
    run: guardAction(() => openPull()),
  },
  {
    id: 'git.fetch', icon: 'fetch',
    text: () => tr('Fetch', '获取'),
    description: () => (isFetching() ? tr('Fetch in progress…', '正在获取…') : ''),
    isEnabled: canFetch,
    run: guardAction(() => fetchRepos()),
  },
  {
    id: 'git.unshallow',
    text: () => tr('Unshallow Repository', '取消浅克隆'),
    isVisible: () => shallowRepos().length > 0,
    isEnabled: () => !isFetching(),
    run: guardAction(unshallow),
  },
];
registerActions(...actions);
startIncomingChecks();
