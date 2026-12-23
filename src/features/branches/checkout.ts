/** 签出本地分支、远程分支、标签与版本，以及由它们组合出的“签出并更新/变基”。 */
import { rpc } from '@/api/client';
import type { Root } from '@/api/contract';
import { runUpdate } from '@/features/sync/update';
import { tr } from '@/i18n';
import { getSettings } from '@/state/settings';
import { services } from '@/services';
import type { CheckoutOptions } from '@/services';
import { notify, notifyError } from '@/state/notifications';
import { getRepo, reloadRepos } from '@/state/project';
import { runTask } from '@/state/tasks';
import { confirm } from '@/ui';
import { askNewBranch } from './NewBranchDialog';
import { errorText, rollbackCheckout, runMulti } from './execute';
import { joinLimited } from './names';
import { branchOf, findRef, localBranch, repoNames, reposOf, shortRemoteName } from './refs';

const display = (ref: string) => ref.replace(/^refs\/(tags|heads)\//, '').replace(/\^0$/, '');
/** 完整哈希在提示里只显示前 8 位。 */
const label = (ref: string) => (/^[0-9a-f]{40,64}$/.test(ref) ? ref.slice(0, 8) : display(ref));

const checkoutProposal = (r: { previous: { root: Root; branch: string | null }[] } | null, roots: Root[]) => {
  const names = new Set((r?.previous ?? reposOf(roots).map((x) => ({ branch: x.branch }))).map((p) => p.branch));
  const back = names.size === 1 ? ([...names][0] ?? null) : null;
  return tr(`You may rollback (checkout back to ${back ?? 'previous branch'}) not to let branches diverge.`, `你可以回滚（签回${back ? ` ${back}` : '之前的分支'}），避免各仓库的分支不一致。`);
};

export async function checkoutRef(roots: Root[], ref: string, detach = false): Promise<boolean> {
  const name = label(ref);
  const errorTitle = tr(`Could not checkout ${name}`, `无法签出 ${name}`);
  const done = await runMulti(roots, tr(`Checking out ${name}…`, `正在签出 ${name}…`), (left, mode, taskId) => rpc('branch.checkout', { roots: left, ref, detach, mode, taskId }), {
    operation: 'checkout',
    errorTitle,
    allowForce: true,
    rollback: { proposal: checkoutProposal(null, roots), run: (r) => rollbackCheckout(r) },
  });
  if (!done?.ok) return false;
  const { succeeded, skipped } = done.result;
  if (!succeeded.length) {
    notify({ type: 'error', title: errorTitle, content: tr('Revision not found', '未找到修订') });
    return false;
  }
  if (skipped.length)
    notify({
      title: tr(`Checked out ${name} in ${joinLimited(repoNames(succeeded))}`, `已在 ${joinLimited(repoNames(succeeded))} 中签出 ${name}`),
      content: tr(`Revision not found in ${joinLimited(repoNames(skipped))}`, `在 ${joinLimited(repoNames(skipped))} 中未找到修订`),
      actions: [{ text: tr('Rollback', '回滚'), run: () => rollbackCheckout(done.result) }],
    });
  else notify({ content: tr(`Checked out ${name}`, `已签出 ${name}`) });
  return true;
}

export interface CreateOptions {
  name: string;
  /** 缺省为 HEAD。 */
  start?: string;
  startLabel?: string;
  checkout: boolean;
  overwrite: boolean;
  track?: string | false;
}

/** 直接新建，不再询问；同名分支的取舍由调用方决定。 */
export async function createBranch(roots: Root[], o: CreateOptions): Promise<boolean> {
  if (!roots.length) return true;
  const from = o.startLabel ?? (o.start && o.start !== 'HEAD' ? label(o.start) : null);
  const done = await runMulti(
    roots,
    tr(`Creating branch ${o.name}…`, `正在创建分支 ${o.name}…`),
    (left, mode, taskId) => rpc('branch.create', { roots: left, name: o.name, start: o.start === 'HEAD' ? undefined : o.start, checkout: o.checkout, overwrite: o.overwrite, track: o.track, mode, taskId }),
    {
      operation: o.checkout ? 'checkout' : 'branch creation',
      errorTitle: tr(`Could not create new branch ${o.name}`, `无法创建新分支 ${o.name}`),
      allowForce: true,
      rollback: {
        proposal: o.checkout
          ? tr(`You may rollback (checkout previous branch back, and delete ${o.name}) not to let branches diverge.`, `你可以回滚（签回之前的分支并删除 ${o.name}），避免各仓库的分支不一致。`)
          : tr(`You may rollback (delete ${o.name}) not to let branches diverge.`, `你可以回滚（删除 ${o.name}），避免各仓库的分支不一致。`),
        run: (r) => rollbackCheckout(r, o.name),
      },
    },
  );
  if (!done?.ok) return false;
  notify({ content: o.checkout && from ? tr(`Checked out new branch ${o.name} from ${from}`, `已从 ${from} 签出新分支 ${o.name}`) : tr(`Branch ${o.name} was created`, `已创建分支 ${o.name}`) });
  return true;
}

/** 本地分支是否有起点里不存在的提交。 */
async function hasMoreCommits(roots: Root[], name: string, start: string): Promise<boolean> {
  const existing = reposOf(roots).filter((r) => localBranch(r, name));
  if (!existing.length) return false;
  return runTask(tr('Checking existing commits…', '正在检查已有提交…'), async () => {
    for (const r of existing) {
      const c = await rpc('branch.compare', { root: r.root, a: start, b: `refs/heads/${name}` });
      if (c.onlyInB > 0) return true;
    }
    return false;
  });
}

const split = (roots: Root[], name: string) => {
  const repos = reposOf(roots);
  return { having: repos.filter((r) => localBranch(r, name)).map((r) => r.root), missing: repos.filter((r) => !localBranch(r, name)).map((r) => r.root) };
};

/** 同名本地分支可能已存在时的新建（IDEA GitBranchCheckoutOperation）：会丢失提交时先询问。 */
export async function createOrCheckout(roots: Root[], o: CreateOptions): Promise<boolean> {
  const start = o.start ?? 'HEAD';
  const from = o.startLabel ?? label(start);
  const { name, overwrite } = o;
  let ahead: boolean;
  try {
    ahead = await hasMoreCommits(roots, name, start);
  } catch (e) {
    notifyError(tr(`Could not checkout ${from}`, `无法签出 ${from}`), e);
    return false;
  }
  const { having, missing } = split(roots, name);
  const title = tr(`Checkout ${from}`, `签出 ${from}`);
  const intro = tr(`Local branch '${name}' has commits that do not exist in '${from}'.`, `本地分支“${name}”有“${from}”中不存在的提交。`);

  if (!o.checkout) {
    if (ahead) {
      const ok = await confirm({
        title,
        message: `${intro} ${overwrite ? tr('Do you want to drop local commits?', '要丢弃本地提交吗？') : tr('Do you want to create a branch in other repositories?', '要在其他仓库中创建分支吗？')}`,
        okText: overwrite ? tr('Drop Local Commits', '丢弃本地提交') : tr('Create', '创建'),
        danger: overwrite,
      });
      if (!ok) return false;
    }
    if (overwrite && having.length) {
      // 当前分支不能用 git branch -f 移动，只能重新签出。
      const current = having.filter((r) => getRepo(r)?.branch === name);
      const others = having.filter((r) => getRepo(r)?.branch !== name);
      if (!(await createBranch(current, { ...o, checkout: true, overwrite: true })) || !(await createBranch(others, { ...o, overwrite: true }))) return false;
    }
    return createBranch(missing, { ...o, overwrite: false });
  }

  let resolution: 'local' | 'reset' | 'rebase' = overwrite ? 'reset' : 'local';
  if (ahead) {
    const r = await confirm({
      title,
      message: `${intro} ${
        overwrite
          ? tr(`Rebase '${name}' onto '${from}', or drop local commits?`, `要将“${name}”变基到“${from}”，还是丢弃本地提交？`)
          : tr(`Rebase '${name}' onto '${from}', or checkout '${name}'?`, `要将“${name}”变基到“${from}”，还是签出“${name}”？`)
      }`,
      okText: tr('Rebase onto Remote', '变基到远程'),
      extra: { id: 'other', text: overwrite ? tr('Drop Local Commits', '丢弃本地提交') : tr('Checkout Local Branch', '签出本地分支') },
    });
    if (!r) return false;
    if (r === 'ok') resolution = 'rebase';
  }
  if (having.length) {
    if (resolution === 'rebase') await services.rebaseOnto(having, start, name);
    else if (resolution === 'reset') {
      if (!(await createBranch(having, { ...o, overwrite: true }))) return false;
    } else if (!(await checkoutRef(having, name))) return false;
  }
  return !missing.length || createBranch(missing, { ...o, overwrite: false });
}

/** 远程分支对应的本地分支名；同名本地分支跟踪着别的远程分支时让用户另取。 */
async function localNameFor(roots: Root[], remote: string): Promise<{ name: string; overwrite: boolean } | null> {
  const name = shortRemoteName(roots, remote);
  const foreign = reposOf(roots).some((r) => {
    const t = localBranch(r, name)?.tracking;
    return t && t.upstream !== remote;
  });
  if (!foreign) return { name, overwrite: true };
  const o = await askNewBranch({ roots, title: tr(`Checkout ${remote}`, `签出 ${remote}`), name, operation: 'checkout', showOverwrite: true, fixedRoots: true });
  return o && { name: o.name, overwrite: o.overwrite };
}

export async function checkoutRemote(roots: Root[], remote: string): Promise<boolean> {
  const having = reposOf(roots).filter((r) => findRef(r, 'remote', remote)).map((r) => r.root);
  const target = await localNameFor(having.length ? having : roots, remote);
  if (!target) return false;
  const targets = having.length ? having : roots;
  const local = { name: target.name, start: remote, startLabel: remote, checkout: true, overwrite: target.overwrite };
  return createOrCheckout(targets, local);
}

/** 先建好本地分支，再变基到当前分支（远程分支）；本地分支直接变基。 */
export async function checkoutAndRebase(roots: Root[], name: string, kind: 'local' | 'remote') {
  let local = name;
  if (kind === 'remote') {
    const target = await localNameFor(roots, name);
    if (!target) return;
    local = target.name;
    if (reposOf(roots).some((r) => r.branch === local)) {
      notify({ type: 'error', title: tr('Checkout and Rebase failed', '签出并变基失败'), content: tr(`Cannot overwrite current branch ${local}`, `无法覆盖当前分支 ${local}`) });
      return;
    }
    if (!(await createOrCheckout(roots, { name: local, start: name, startLabel: name, checkout: false, overwrite: target.overwrite }))) return;
  }
  const onto = new Map(reposOf(roots).flatMap((r) => ((o) => (o ? [[r.root, o] as const] : []))(branchOf(r) ?? r.head)));
  if (onto.size) await services.rebaseOnto([...onto.keys()], (root) => onto.get(root)!, local);
}

/** 更新指定的本地分支：当前分支走完整更新，其余只做快进。 */
export async function updateBranches(roots: Root[], names: string[]) {
  const wanted = new Set(names);
  const repos = reposOf(roots);
  const current = repos.filter((r) => r.branch && wanted.has(r.branch)).map((r) => r.root);
  const others = repos.flatMap((r) => r.localBranches.filter((b) => wanted.has(b.name) && b.name !== r.branch && b.tracking && !b.worktree).map((b) => ({ root: r.root, branch: b.name })));
  if (others.length) {
    try {
      const errors = await runTask(tr('Updating branches…', '正在更新分支…'), async (taskId) => {
        const out = [];
        for (const t of others) {
          const r = await rpc('sync.updateBranch', { ...t, taskId });
          out.push(...r.errors.map((e) => ({ ...e, message: `${t.branch}: ${e.message}` })));
        }
        return out;
      });
      const ok = others.length - errors.length;
      if (errors.length) notify({ type: 'error', title: tr('Update failed', '更新失败'), content: errorText(errors) });
      if (ok > 0) notify({ content: tr(`Fetched ${ok} ${ok === 1 ? 'target' : 'targets'}`, `已获取 ${ok} 个目标`) });
      await reloadRepos();
    } catch (e) {
      notifyError(tr('Update failed', '更新失败'), e);
    }
  }
  // 与 IDEA 一致：从分支菜单更新时按已选的方式直接执行，不弹选项框。
  if (current.length) await runUpdate({ roots: current, method: getSettings().git.updateMethod });
}

export async function checkoutAndUpdate(roots: Root[], name: string) {
  if (!(await checkoutRef(roots, name))) return;
  const on = reposOf(roots).filter((r) => r.branch === name).map((r) => r.root);
  if (on.length) await updateBranches(on, [name]);
}

/** services.checkout：按引用的种类选择流程。 */
export async function checkoutAny(roots: Root[], ref: string, o: CheckoutOptions = {}): Promise<boolean> {
  if (o.newBranch) return createBranch(roots, { name: o.newBranch, start: ref, checkout: true, overwrite: !!o.overwrite, track: o.track });
  if (o.detach) return checkoutRef(roots, ref, true);
  const repos = reposOf(roots);
  if (repos.some((r) => localBranch(r, ref))) return checkoutRef(roots, ref);
  if (repos.some((r) => findRef(r, 'remote', ref))) return checkoutRemote(roots, ref);
  if (repos.some((r) => findRef(r, 'tag', ref))) return checkoutRef(roots, `refs/tags/${ref}`);
  return checkoutRef(roots, ref);
}

