/** 新建工作树。 */
import { useState } from 'react';
import { rpc, toRpcError } from '@/api/client';
import type { Root } from '@/api/contract';
import { displayPath, expandHome, isAbsolute, joinPath, splitPath } from '@/app/paths';
import { pickDirectory } from '@/app/pickers';
import { tr } from '@/i18n';
import { openDialog } from '@/state/dialogs';
import type { DialogProps } from '@/state/dialogs';
import { notify, notifyError } from '@/state/notifications';
import { getRepo, reloadRepos, useRepo } from '@/state/project';
import { cancelTask, runTask } from '@/state/tasks';
import { Button, Checkbox, Dialog, IconButton, TextField, choose } from '@/ui';
import { naturalCompare } from '@/ui/list';
import './branches.css';
import { focusField } from './focusField';
import { cleanBranchName, cleanOnTyping } from './names';
import { checkedOutIn, defaultProjectName, validateWorktree } from './worktreeForm';
import type { WorktreeField, WorktreeForm } from './worktreeForm';
import { openWorktree, worktreeName } from './worktrees';

interface Initial {
  kind: 'local' | 'remote';
  name: string;
}

const FIELDS: WorktreeField[] = ['branch', 'newBranch', 'project', 'location'];

function WorktreeDialog({ root, initial, close }: { root: Root; initial?: Initial } & DialogProps<string>) {
  const repo = useRepo(root);
  const main = repo?.worktrees.find((w) => w.isMain)?.path ?? root;
  const mainDir = splitPath(main);
  const [f, setF] = useState<WorktreeForm>(() => ({
    kind: initial?.kind ?? null, branch: initial?.name ?? '', withNewBranch: false, newBranch: '',
    project: defaultProjectName(mainDir.name, initial?.name ?? ''), location: displayPath(mainDir.parent),
  }));
  /** 用户改过项目名后不再随分支变化。 */
  const [renamed, setRenamed] = useState(false);
  const [tried, setTried] = useState(false);
  const [failure, setFailure] = useState<{ field: WorktreeField; text: string } | null>(null);
  const [task, setTask] = useState<string | null>(null);
  if (!repo) return null;
  const issues = validateWorktree(f, repo);
  const problem = (field: WorktreeField, level: 'error' | 'warning') => {
    if (failure?.field === field) return level === 'error' ? <span className="br-prewrap">{failure.text}</span> : undefined;
    const i = issues[field];
    // 警告随时提示，错误等点过确定后再标红。
    return i?.level === level && (tried || level === 'warning') ? i.text : undefined;
  };
  const set = (p: Partial<WorktreeForm>) => {
    setFailure(null);
    setF((o) => {
      const n = { ...o, ...p };
      if (!renamed && !('project' in p)) n.project = defaultProjectName(mainDir.name, n.withNewBranch && n.newBranch ? cleanBranchName(n.newBranch) : n.branch);
      return n;
    });
  };
  const target = joinPath(expandHome(f.location), f.project.trim());

  const pickBranch = async (anchor: HTMLElement) => {
    const byName = <T extends { name: string }>(l: T[]) => [...l].sort((a, b) => naturalCompare(a.name, b.name));
    const items = [
      ...byName(repo.localBranches).map((b, i) => {
        const w = checkedOutIn(repo, b.name);
        return { value: `local ${b.name}`, text: b.name, icon: 'branch', secondary: w && worktreeName(w), separatorAbove: i === 0 ? tr('Local', '本地') : undefined };
      }),
      ...byName(repo.remoteBranches).map((b, i) => ({ value: `remote ${b.name}`, text: b.name, icon: 'branch', separatorAbove: i === 0 ? tr('Remote', '远程') : undefined })),
    ];
    const v = await choose({ items, anchor, matchWidth: true, selected: f.kind ? `${f.kind} ${f.branch}` : undefined });
    if (!v) return;
    const at = v.indexOf(' ');
    set({ kind: v.slice(0, at) as 'local' | 'remote', branch: v.slice(at + 1) });
  };
  const browse = async () => {
    const dir = await pickDirectory({ title: tr('Location of the worktree', '工作树的位置'), defaultPath: expandHome(f.location) });
    if (dir) set({ location: displayPath(dir) });
  };
  const fail = (field: WorktreeField, text: string) => {
    setFailure({ field, text });
    focusField(`br-wt-${field}`);
  };
  const ok = async () => {
    if (task) return;
    setTried(true);
    const bad = FIELDS.find((x) => issues[x]?.level === 'error');
    if (bad) return focusField(`br-wt-${bad}`);
    if (!isAbsolute(target)) return fail('location', tr('Enter an absolute path', '请输入绝对路径'));
    try {
      await runTask(tr('Creating worktree…', '正在创建工作树…'), (taskId) => {
        setTask(taskId);
        return rpc('worktree.add', { root, path: target, ref: f.branch, newBranch: f.withNewBranch ? cleanBranchName(f.newBranch) : undefined, taskId });
      });
      close(target);
    } catch (e) {
      const err = toRpcError(e);
      if (err.canceled) return;
      if (err.code === 'checkedOut') fail('branch', tr('Selected branch is checked out, so a new branch is required', '所选分支已签出，因此需要新建分支'));
      else if (err.code === 'alreadyExists') fail('project', err.message);
      else notifyError(tr('Worktree creation failed', '创建工作树失败'), err);
    } finally {
      setTask(null);
    }
  };

  return (
    <Dialog title={tr('New Worktree', '新建工作树')} width={520} okText={tr('Create Worktree', '创建工作树')} busy={!!task} onOk={() => void ok()} onCancel={() => (task ? cancelTask(task) : close())}>
      <div className="br-grid">
        <span>{tr('From branch:', '从分支:')}</span>
        <TextField
          id="br-wt-branch"
          value={f.branch}
          onChange={() => {}}
          readOnly
          className="br-picker"
          placeholder={tr('Select branch', '选择分支')}
          aria-label={tr('From branch:', '从分支:')}
          error={problem('branch', 'error')}
          warning={problem('branch', 'warning')}
          prefix="branch"
          onKeyDown={(e) => {
            if (e.key !== ' ' && e.key !== 'ArrowDown') return;
            e.preventDefault();
            void pickBranch(e.currentTarget.closest<HTMLElement>('.field')!);
          }}
          onMouseDown={(e) => void pickBranch(e.currentTarget.closest<HTMLElement>('.field')!)}
          suffix={<IconButton icon="chevronDown" size="inline" tabIndex={-1} text={tr('Select branch', '选择分支')} onClick={(e) => void pickBranch(e.currentTarget.closest<HTMLElement>('.field')!)} />}
        />
        <Checkbox checked={f.withNewBranch} onChange={(v) => set({ withNewBranch: v })}>{tr('New branch:', '新分支:')}</Checkbox>
        <TextField id="br-wt-newBranch" value={f.newBranch} disabled={!f.withNewBranch} onChange={(v) => set({ newBranch: cleanOnTyping(v) })} error={problem('newBranch', 'error')} aria-label={tr('New branch:', '新分支:')} />
        <label htmlFor="br-wt-project">{tr('Project name:', '项目名称:')}</label>
        <TextField id="br-wt-project" value={f.project} autoFocus selectOnFocus onChange={(v) => { setRenamed(true); set({ project: v }); }} error={problem('project', 'error')} />
        <label htmlFor="br-wt-location">{tr('Location:', '位置:')}</label>
        <div className="br-row">
          <TextField id="br-wt-location" value={f.location} onChange={(v) => set({ location: v })} error={problem('location', 'error')} />
          <Button onClick={() => void browse()}>{tr('Browse…', '浏览…')}</Button>
        </div>
        <div className="br-wide br-gray br-wrap">
          {tr('The worktree will be created in:', '工作树将创建在:')}
          <br />
          {displayPath(target)}
        </div>
      </div>
    </Dialog>
  );
}

/** 新建并在新窗口中打开。 */
export async function newWorktree(root: Root, initial?: Initial): Promise<void> {
  if (getRepo(root)?.fresh) {
    notify({ type: 'error', title: tr('Worktree creation failed', '创建工作树失败'), content: tr('There are no commits in the repository yet', '仓库中还没有提交') });
    return;
  }
  const path = await openDialog(WorktreeDialog, { root, initial });
  if (!path) return;
  notify({ content: tr(`Created worktree ${displayPath(path)}`, `已创建工作树 ${displayPath(path)}`), actions: [{ text: tr('Open', '打开'), run: () => openWorktree(path) }], sticky: false });
  await openWorktree(path);
  await reloadRepos().catch((e) => void notifyError(tr('Could not refresh repositories', '无法刷新仓库信息'), e));
}
