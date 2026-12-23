/** 分支与标签的小型对话框及其流程：新建、重命名、签出任意引用、新建标签、上游。 */
import { useEffect, useMemo, useState } from 'react';
import { rpc, toRpcError } from '@/api/client';
import type { Root } from '@/api/contract';
import { tr } from '@/i18n';
import { openDialog } from '@/state/dialogs';
import type { DialogProps } from '@/state/dialogs';
import { notify, notifyError } from '@/state/notifications';
import { getRepo, reloadRepos, useProject } from '@/state/project';
import { runTask } from '@/state/tasks';
import { Button, Checkbox, ComboBox, Dialog, Select, TextArea, TextField, choose, confirm, prompt } from '@/ui';
import './branches.css';
import { checkoutRef, createOrCheckout } from './checkout';
import { errorText, runMulti } from './execute';
import { focusField } from './focusField';
import { askNewBranch } from './NewBranchDialog';
import { branchOf, commonCurrent, reposOf } from './refs';

// ── 新建与重命名 ──

const EMPTY_REPO = () => tr('Cannot create new branch in empty repository. Make initial commit first', '无法在空仓库中创建新分支，请先进行首次提交');

export async function newBranchDialog(roots: Root[], o: { start?: string; startLabel?: string; name?: string } = {}): Promise<void> {
  const repos = reposOf(roots);
  if (!repos.length) return;
  if (repos.some((r) => r.fresh)) {
    notify({ type: 'error', title: tr('Could not create new branch', '无法创建新分支'), content: EMPTY_REPO() });
    return;
  }
  const label = o.startLabel ?? (o.start && /^[0-9a-f]{40,64}$/.test(o.start) ? o.start.slice(0, 8) : o.start);
  const current = commonCurrent(roots);
  const r = await askNewBranch({
    roots,
    title: label ? tr(`Create Branch from ${label}`, `从 ${label} 创建分支`) : tr('Create New Branch', '创建新分支'),
    // 分离 HEAD 时没有可用的初始名称。
    name: o.name ?? (o.start || !repos.some((x) => branchOf(x) === current) ? '' : (current ?? '')),
    operation: 'create',
    showCheckout: true,
    showOverwrite: true,
  });
  if (r) await createOrCheckout(r.roots, { name: r.name, start: o.start, startLabel: label, checkout: r.checkout, overwrite: r.overwrite });
}

export async function renameBranch(roots: Root[], oldName: string): Promise<void> {
  const hasUpstream = reposOf(roots).some((r) => r.localBranches.some((b) => b.name === oldName && b.tracking));
  const o = await askNewBranch({ roots, title: tr(`Rename Branch ${oldName}`, `重命名分支 ${oldName}`), name: oldName, operation: 'rename', showUnsetUpstream: hasUpstream });
  if (!o) return;
  const newName = o.name;
  const errorTitle = tr(`Could not rename ${oldName} to ${newName}`, `无法将 ${oldName} 重命名为 ${newName}`);
  const done = await runMulti(roots, tr(`Renaming ${oldName}…`, `正在重命名 ${oldName}…`), (left) => rpc('branch.rename', { roots: left, oldName, newName, unsetUpstream: o.unsetUpstream }), {
    operation: 'rename',
    errorTitle,
    rollback: {
      proposal: tr(`You may rollback (rename branch back to ${oldName}) not to let branches diverge.`, `你可以回滚（把分支名改回 ${oldName}），避免各仓库的分支不一致。`),
      run: async (r) => {
        try {
          const b = await rpc('branch.rename', { roots: r.succeeded, oldName: newName, newName: oldName });
          await reloadRepos();
          if (b.errors.length) notify({ type: 'error', title: tr('Rollback failed', '回滚失败'), content: errorText(b.errors) });
          else notify({ title: tr('Rollback successful', '回滚成功'), content: tr(`Renamed back to ${oldName}`, `已改回 ${oldName}`) });
        } catch (e) {
          notifyError(tr('Rollback failed', '回滚失败'), e);
        }
      },
    },
  });
  if (done?.ok) notify({ content: tr(`Branch ${oldName} was renamed to ${newName}`, `分支 ${oldName} 已重命名为 ${newName}`) });
}

// ── 签出标签或修订 ──

function CheckoutRefDialog({ roots, close }: { roots: Root[] } & DialogProps<string>) {
  const [value, setValue] = useState('');
  const names = useMemo(() => [...new Set(reposOf(roots).flatMap((r) => [...r.localBranches, ...r.remoteBranches, ...r.tags].map((b) => b.name)))], [roots]);
  const ref = value.trim();
  return (
    <Dialog title={tr('Checkout', '签出')} width={440} okDisabled={!ref} onOk={() => ref && close(ref)}>
      <div className="br-form">
        <label htmlFor="br-ref">{tr('Enter reference (branch, tag) name or commit hash:', '输入引用（分支、标记）名称或提交哈希：')}</label>
        <ComboBox id="br-ref" value={value} onChange={setValue} options={names} autoFocus />
      </div>
    </Dialog>
  );
}

/** 任意引用都进入分离 HEAD，本地分支名也不例外。 */
export async function checkoutTagOrRevision(roots: Root[]): Promise<void> {
  const ref = await openDialog(CheckoutRefDialog, { roots });
  if (ref) await checkoutRef(roots, ref, true);
}

// ── 标签 ──

const tagNameError = (v: string) => (/\s/.test(v) || !v ? tr('Tag name must not be empty or contain spaces', '标记名称不能为空或包含空格') : null);
const created = (name: string) => notify({ title: name, content: tr(`Created tag ${name} successfully.`, `已成功创建标记 ${name}。`) });

/** 在指定提交上创建轻量标签。 */
async function tagOnCommit(root: Root, target: string): Promise<void> {
  const label = /^[0-9a-f]{40,64}$/.test(target) ? target.slice(0, 8) : target;
  const existing = new Set(getRepo(root)?.tags.map((t) => t.name));
  const name = await prompt({
    title: tr(`Create New Tag On ${label}`, `在 ${label} 上创建新标记`),
    message: tr('Enter the name of new tag', '输入新标记的名称'),
    validate: (v) => tagNameError(v) ?? (existing.has(v) ? tr('The tag with the same name exists.', '已存在同名标记。') : null),
  });
  if (!name) return;
  try {
    await runTask(tr(`Creating tag ${name}…`, `正在创建标记 ${name}…`), () => rpc('tag.create', { root, name, target }), { cancellable: false });
    await reloadRepos();
    created(name);
  } catch (e) {
    notifyError(tr('Could not create tag', '无法创建标记'), e);
  }
}

function TagDialog({ root: initial, close }: { root: Root } & DialogProps<true>) {
  const repos = useProject((s) => s.repos);
  const [root, setRoot] = useState(initial);
  const [name, setName] = useState('');
  const [force, setForce] = useState(false);
  const [commit, setCommit] = useState('');
  const [message, setMessage] = useState('');
  const [commitState, setCommitState] = useState<{ error?: string; ok?: boolean }>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const repo = repos.find((r) => r.root === root);
  const exists = !!repo?.tags.some((t) => t.name === name.trim());
  useEffect(() => setCommitState({}), [root, commit]);

  const validate = async (): Promise<boolean> => {
    if (!commit.trim()) return true;
    try {
      const hash = await rpc('repo.resolve', { root, rev: commit.trim() });
      setCommitState(hash ? { ok: true } : { error: tr('The commit or object name is invalid.', '提交或对象名称无效。') });
      return !!hash;
    } catch (e) {
      setCommitState({ error: toRpcError(e).message });
      return false;
    }
  };
  const ok = async () => {
    const tag = name.trim();
    if (tagNameError(tag)) {
      setError(tagNameError(tag));
      return focusField('br-tag');
    }
    if (busy) return;
    setBusy(true);
    try {
      if (!(await validate())) return focusField('br-tag-commit');
      await runTask(
        tr(`Creating tag ${tag}…`, `正在创建标记 ${tag}…`),
        () => rpc('tag.create', { root, name: tag, target: commit.trim() || undefined, message: message.trim() ? message : undefined, force: force && exists }),
        { cancellable: false },
      );
      close(true);
      await reloadRepos();
      created(tag);
    } catch (e) {
      notifyError(tr('Could not create tag', '无法创建标记'), e);
    } finally {
      setBusy(false);
    }
  };
  const nameError = error ?? (exists && !force ? tr('The tag with the same name exists.', '已存在同名标记。') : undefined);
  return (
    <Dialog title={tr('Create Tag', '创建标记')} width={500} okText={tr('Create Tag', '创建标记')} okDisabled={!name.trim() || (exists && !force)} busy={busy} onOk={() => void ok()}>
      <div className="br-grid">
        <span>{tr('Git Root:', 'Git 根:')}</span>
        <Select value={root} onChange={setRoot} aria-label={tr('Git Root:', 'Git 根:')} options={repos.map((r) => ({ value: r.root, label: r.name, trailing: r.root }))} />
        <span>{tr('Current Branch:', '当前分支:')}</span>
        <b className="selectable br-wrap">{(repo && branchOf(repo)) ?? repo?.head?.slice(0, 8) ?? ''}</b>
        <label htmlFor="br-tag">{tr('Tag Name:', '标记名称:')}</label>
        <div className="br-row">
          <TextField id="br-tag" value={name} onChange={(v) => { setName(v); setError(null); }} error={nameError} autoFocus />
          <Checkbox checked={force && exists} disabled={!exists} onChange={setForce}>{tr('Force', '强制')}</Checkbox>
        </div>
        <label htmlFor="br-tag-commit">{tr('Commit:', '提交:')}</label>
        <div className="br-row">
          <TextField id="br-tag-commit" value={commit} onChange={setCommit} placeholder="HEAD" error={commitState.error} />
          <Button disabled={!commit.trim()} onClick={() => void validate()}>{commitState.ok ? tr('Valid', '有效') : tr('Validate', '验证')}</Button>
        </div>
        <span className="br-top">{tr('Message:', '消息:')}</span>
        <TextArea aria-label={tr('Message:', '消息:')} value={message} onChange={setMessage} rows={5} />
      </div>
    </Dialog>
  );
}

export async function newTagDialog(root: Root, target?: string): Promise<void> {
  if (target) return tagOnCommit(root, target);
  if (getRepo(root)?.fresh) {
    notify({ type: 'error', title: tr('Could not create tag', '无法创建标记'), content: tr('There are no commits in the repository yet', '仓库中还没有提交') });
    return;
  }
  await openDialog(TagDialog, { root });
}

// ── 上游 ──

const NONE = '\0none';

/** 选择或取消本地分支跟踪的远程分支。 */
export async function setUpstream(root: Root, branch: string): Promise<void> {
  const repo = getRepo(root);
  if (!repo) return;
  const cur = repo.localBranches.find((b) => b.name === branch)?.tracking?.upstream;
  const picked = await choose({
    title: tr(`Upstream of ${branch}`, `${branch} 的上游`),
    items: [
      ...(cur ? [{ value: NONE, text: tr('Unset Upstream', '取消设置上游') }] : []),
      // 同名远程分支最可能是目标，排在最前。
      ...[...repo.remoteBranches].sort((a, b) => Number(b.shortName === branch) - Number(a.shortName === branch)).map((b, i) => ({ value: b.name, text: b.name, icon: 'branch', separatorAbove: !!cur && i === 0 })),
    ],
    selected: cur,
  });
  // cur 可能还没刷新：选了与它相同的也照常执行，重复设置没有副作用。
  if (!picked) return;
  const upstream = picked === NONE ? null : picked;
  if (!upstream && !(await confirm({ title: tr('Unset Upstream', '取消设置上游'), message: tr(`Stop tracking '${cur}' in '${branch}'?`, `让“${branch}”不再跟踪“${cur}”？`), okText: tr('Unset', '取消设置') }))) return;
  try {
    await rpc('branch.setUpstream', { root, branch, upstream });
    await reloadRepos();
    notify({ content: upstream ? tr(`Branch ${branch} now tracks ${upstream}`, `分支 ${branch} 现在跟踪 ${upstream}`) : tr(`Branch ${branch} no longer tracks ${cur}`, `分支 ${branch} 不再跟踪 ${cur}`) });
  } catch (e) {
    notifyError(upstream ? tr(`Could not set upstream of branch ${branch}`, `无法设置分支 ${branch} 的上游`) : tr(`Could not unset upstream of branch ${branch}`, `无法取消分支 ${branch} 的上游`), e);
  }
}
