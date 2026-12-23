/** 分支、标签的操作菜单：分支弹窗、仪表盘与日志提交右键菜单共用。 */
import { rpc } from '@/api/client';
import type { Hash, RefLabel, RepoInfo, Root } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { isFetching } from '@/features/sync/fetch';
import { tr } from '@/i18n';
import { services } from '@/services';
import type { Services } from '@/services';
import { notifyError } from '@/state/notifications';
import { getRepo, reloadRepos } from '@/state/project';
import { runTask } from '@/state/tasks';
import type { MenuEntry } from '@/ui';
import { checkoutAndRebase, checkoutAndUpdate, checkoutRef, checkoutRemote, updateBranches } from './checkout';
import { compareBranches, compareWithWorktree } from './compare';
import { newBranchDialog, renameBranch, setUpstream } from './dialogs';
import { quoted } from './names';
import { allRoots, branchOf, commonCurrent, findRef, fullRef, isCurrentIn, isMultiRoot, isProtected, localBranch, reposOf, revOf, shortRemoteName, syncRoots } from './refs';
import type { BranchTarget } from './refs';
import { deleteLocalBranch, deleteRemoteBranches, deleteTag, pushTag } from './remove';
import { newWorktree } from './WorktreeDialog';
import { openWorktree, worktreeName } from './worktrees';

export type { BranchTarget } from './refs';

const FRESH = () => tr('This action is not possible before the first commit.', '空仓库中无法执行此操作。');
const noTracking = (name: string) => tr(`Tracked branch is not configured for '${name}'`, `没有为“${name}”配置跟踪分支`);

/** 当前位置在文案里的写法：各仓库不一致时为“当前分支”。 */
export const currentText = (roots: Root[]) => {
  const cur = commonCurrent(roots);
  return cur ? quoted(cur) : tr('current branch', '当前分支');
};

/** 默认的比较对象：共同的当前分支，分歧时为 HEAD。 */
export const compareTarget = (roots: Root[]) => {
  const cur = commonCurrent(roots);
  return cur && reposOf(roots).every((r) => branchOf(r)) ? cur : 'HEAD';
};

export function updateState(repos: RepoInfo[], name: string): { visible: boolean; reason?: string } {
  if (!repos.some((r) => r.remotes.length)) return { visible: false };
  const branches = repos.map((r) => localBranch(r, name)).filter((b) => !!b);
  const elsewhere = branches.find((b) => b.worktree);
  if (elsewhere?.worktree) {
    const w = worktreeName({ path: elsewhere.worktree });
    return { visible: true, reason: tr(`Branch cannot be updated, as it is checked out in worktree ${w}`, `分支已在工作树 ${w} 中签出，无法更新`) };
  }
  if (isFetching()) return { visible: true, reason: tr('Update is already running', '更新已在运行') };
  return { visible: true, reason: branches.some((b) => b.tracking) ? undefined : noTracking(name) };
}

async function pullInto(roots: Root[], name: string, rebase: boolean) {
  const title = tr('Pull failed', '拉取失败');
  try {
    for (const r of reposOf(roots)) {
      const b = r.remoteBranches.find((x) => x.name === name);
      if (!b) continue;
      const result = await runTask(tr(`Pulling ${name}…`, `正在拉取 ${name}…`), (taskId) => rpc('sync.pull', { root: r.root, remote: b.remote, branch: b.shortName, options: rebase ? ['--rebase'] : [], taskId }));
      await reloadRepos();
      services.showUpdateResult(result);
    }
  } catch (e) {
    notifyError(title, e);
  }
}

/** 推送标签的条目：不足 6 个目标时平铺，否则收进子菜单。 */
function pushTagEntries(repos: RepoInfo[], name: string): MenuEntry[] {
  const multi = repos.length > 1;
  const entries = repos.flatMap((r) =>
    r.remotes.map((m) => ({
      text: multi ? tr(`Push to ${m.name} in ${r.name}`, `推送到 ${m.name}（${r.name}）`) : tr(`Push to ${m.name}`, `推送到 ${m.name}`),
      icon: 'push',
      run: () => pushTag({ root: r.root, remote: m.name }, name),
    })),
  );
  return entries.length >= 6 ? [{ text: tr('Push Tag', '推送标记'), submenu: entries }] : entries;
}

export function branchMenu(t: BranchTarget): MenuEntry[] {
  const { roots, name, kind } = t;
  const all = reposOf(roots);
  const repos = all.filter((r) => findRef(r, kind, name));
  if (!all.length) return [];
  const fresh = all.some((r) => r.fresh);
  const single = roots.length === 1 && !isMultiRoot();
  const current = all.some((r) => isCurrentIn(r, t));
  const currentEverywhere = all.every((r) => isCurrentIn(r, t));
  const branch = kind === 'local' ? localBranch(repos[0] ?? all[0], name) : undefined;
  const worktree = kind === 'local' ? repos.map((r) => localBranch(r, name)?.worktree).find(Boolean) : undefined;
  const cur = currentText(roots);
  const sel = quoted(name);
  const onBranch = all.every((r) => branchOf(r));
  const isBranch = kind !== 'tag';
  const tracked = kind === 'local' && repos.some((r) => localBranch(r, name)?.tracking);
  const update = kind === 'local' ? updateState(repos, name) : { visible: false };
  const mergeRef = kind === 'tag' && all.some((r) => findRef(r, 'local', name) || findRef(r, 'remote', name)) ? revOf(t) : name;
  const upstream = single && branch?.tracking && !branch.tracking.gone && repos[0].remoteBranches.some((b) => b.name === branch.tracking!.upstream) ? branch.tracking.upstream : null;

  /** needs 所指的服务未提供、或存在空仓库时置灰。 */
  const item = (text: string, run: () => unknown, o: { icon?: string; reason?: string; disabled?: boolean; tooltip?: string; needs?: keyof Services; shortcut?: string } = {}): MenuEntry => {
    const disabled = fresh || !!o.reason || !!o.disabled || (!!o.needs && !hasService(o.needs));
    return { text, icon: o.icon, tooltip: o.tooltip, shortcut: o.shortcut, disabled, disabledReason: fresh ? FRESH() : o.reason, run: async () => void (await run()) };
  };

  return [
    !currentEverywhere && !worktree &&
      item(tr('Checkout', '签出'), () => (kind === 'remote' ? checkoutRemote(roots, name) : checkoutRef(roots, revOf(t)))),
    !!worktree && single && item(tr('Open Worktree…', '打开工作树…'), () => openWorktree(worktree)),
    isBranch && item(tr(`New Branch from ${sel}…`, `从${sel}新建分支…`), () => newBranchDialog(roots, { start: `${fullRef(t)}^0`, startLabel: name, name: kind === 'remote' ? shortRemoteName(roots, name) : name }), { icon: 'add' }),
    isBranch && !current && !worktree &&
      item(tr(`Checkout and Rebase onto ${cur}`, `签出并变基到${cur}`), () => checkoutAndRebase(roots, name, kind as 'local' | 'remote'), {
        needs: 'rebaseOnto',
        tooltip: tr(`Checkout ${name}, and rebase it onto ${cur} in one step (like \`git rebase HEAD ${name}\`)`, `一步完成签出 ${name} 并变基到${cur}（相当于 \`git rebase HEAD ${name}\`）`),
      }),
    kind === 'local' && !current && !worktree && update.visible &&
      item(tr('Checkout and Update', '签出并更新'), () => checkoutAndUpdate(roots, name), {
        reason: tracked ? undefined : noTracking(name),
        needs: 'updateProject',
        tooltip: branch?.tracking && tr(`Checkout ${name}, fetch its tracked branch ${branch.tracking.upstream}, and update it in one step`, `一步完成签出 ${name}、获取其跟踪的分支 ${branch.tracking.upstream} 并更新`),
      }),
    '-',
    isBranch && !current &&
      item(tr(`Compare with ${cur}`, `与${cur}比较`), () => compareBranches(roots, name, compareTarget(roots)), { tooltip: tr(`Show commits in ${name} that are missing in ${cur}`, `显示 ${name} 中有而${cur}中没有的提交`) }),
    item(tr('Show Diff with Working Tree', '显示与工作树的差异'), () => compareWithWorktree(repos.map((r) => r.root), fullRef(t), name), { icon: 'diff', tooltip: tr(`Compare the current working tree with the tree in ${name}`, `比较当前工作树与 ${name} 中的内容`) }),
    '-',
    isBranch && !current &&
      item(tr(`Rebase ${cur} onto ${sel}`, `将${cur}变基到${sel}`), () => services.rebaseOnto(repos.map((r) => r.root), name), { needs: 'rebaseOnto', reason: onBranch ? undefined : tr('Rebase is not possible in the detached HEAD state', '分离 HEAD 状态下无法变基') }),
    !current && item(tr(`Merge ${sel} into ${cur}`, `将${sel}合并到${cur}`), () => services.mergeBranch(repos.map((r) => r.root), mergeRef), { needs: 'mergeBranch' }),
    '-',
    isBranch && single && item(tr(`New Worktree from ${sel}…`, `从${sel}新建工作树…`), () => newWorktree(roots[0], { kind: kind as 'local' | 'remote', name })),
    '-',
    update.visible && item(tr('Update', '更新'), () => updateBranches(roots, [name]), { icon: 'update', reason: update.reason, needs: 'updateProject' }),
    kind === 'local' && item(tr('Push…', '推送…'), () => services.openPush({ roots: repos.map((r) => r.root), branch: name }), { icon: 'push', needs: 'openPush' }),
    !!upstream && { text: tr(`Tracked Branch ${quoted(upstream)}`, `跟踪的分支${quoted(upstream)}`), submenu: () => branchMenu({ roots, name: upstream, kind: 'remote' }) },
    kind === 'remote' && item(tr(`Pull into ${cur} Using Rebase`, `使用变基拉取到${cur}`), () => pullInto(roots, name, true), { needs: 'showUpdateResult', disabled: !onBranch }),
    kind === 'remote' && item(tr(`Pull into ${cur} Using Merge`, `使用合并拉取到${cur}`), () => pullInto(roots, name, false), { needs: 'showUpdateResult', disabled: !onBranch }),
    '-',
    ...(kind === 'tag' ? pushTagEntries(repos, name) : []),
    '-',
    kind === 'local' && item(tr('Rename…', '重命名…'), () => renameBranch(repos.map((r) => r.root), name)),
    // IDEA 只在更新时提供修复上游的入口，这里作为扩展直接给出。
    kind === 'local' && single && repos.some((r) => r.remoteBranches.length) && item(tr('Set Upstream…', '设置上游…'), () => setUpstream(roots[0], name)),
    !current &&
      item(tr('Delete', '删除'), () => (kind === 'local' ? deleteLocalBranch(roots, name) : kind === 'remote' ? deleteRemoteBranches(roots, [name]) : deleteTag(roots, name)), {
        icon: 'delete',
        disabled: kind === 'remote' && isProtected(shortRemoteName(roots, name)),
      }),
  ];
}

// ── 日志提交右键菜单 ──

const KIND = { local: 'local', remote: 'remote', tag: 'tag' } as const;

/** 多仓库同步时，对各仓库都有的分支额外给出“在所有仓库中”。 */
function refMenu(root: Root, name: string, kind: BranchTarget['kind']): MenuEntry[] {
  const own = branchMenu({ roots: [root], name, kind });
  if (!isMultiRoot() || !syncRoots()) return own;
  const roots = commonRoots(name, kind);
  return roots.length ? [{ text: tr('In All Repositories', '在所有仓库中'), submenu: () => branchMenu({ roots, name, kind }) }, '-', ...own] : own;
}

function commonRoots(name: string, kind: BranchTarget['kind']): Root[] {
  const repos = reposOf(allRoots());
  return repos.every((r) => findRef(r, kind, name)) ? repos.map((r) => r.root) : [];
}

/** 提交上的 “Checkout” 条目：有非当前本地分支时为子菜单。 */
export function checkoutCommitMenu(root: Root, hash: Hash, refs: readonly RefLabel[]): MenuEntry[] {
  const short = hash.slice(0, 8);
  const revision = { text: tr(`Revision '${short}'`, `修订“${short}”`), run: async () => void (await checkoutRef([root], hash)) };
  const repo = getRepo(root);
  const locals = refs.filter((r) => r.kind === 'local' && !(repo && branchOf(repo) === r.name));
  if (!locals.length) return [{ ...revision, text: tr(`Checkout Revision '${short}'`, `签出修订“${short}”`) }];
  return [{ text: tr('Checkout', '签出'), submenu: [...locals.map((r) => ({ text: r.name, icon: 'branch', run: async () => void (await checkoutRef([root], r.name)) })), '-', revision] }];
}

/** 提交上各分支、标签的子菜单；超过 2 个分支或 1 个标签时收进一级菜单。 */
export function commitRefsMenu(root: Root, hash: Hash, refs: readonly RefLabel[]): MenuEntry[] {
  const repo = getRepo(root);
  if (!repo) return [];
  const current = branchOf(repo);
  const sub = (r: RefLabel, text: string): MenuEntry => ({ text, submenu: () => refMenu(root, r.name, KIND[r.kind as 'local' | 'remote' | 'tag']) });
  const branches = [...refs.filter((r) => r.kind === 'local' && r.name !== current), ...refs.filter((r) => r.kind === 'remote')];
  const tags = refs.filter((r) => r.kind === 'tag');
  const out: MenuEntry[] = [];
  if (branches.length > 2) out.push({ text: tr('Branches', '分支'), submenu: branches.map((r) => sub(r, r.name)) });
  else out.push(...branches.map((r) => sub(r, tr(`Branch ${quoted(r.name)}`, `分支${quoted(r.name)}`))));
  if (!branches.length)
    out.push({
      text: tr(`Rebase ${currentText([root])} onto Selected Commit`, `将${currentText([root])}变基到所选提交`),
      disabled: !current || hash === repo.head || !hasService('rebaseOnto'),
      disabledReason: current ? undefined : tr('Rebase is not possible in the detached HEAD state', '分离 HEAD 状态下无法变基'),
      run: () => services.rebaseOnto(root, hash),
    });
  if (tags.length > 1) out.push({ text: tr('Tags', '标记'), submenu: tags.map((r) => sub(r, r.name)) });
  else out.push(...tags.map((r) => sub(r, tr(`Tag ${quoted(r.name)}`, `标记${quoted(r.name)}`))));
  return out;
}
