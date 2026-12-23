/** 更新项目前的选项：合并或变基、不再显示、重置到远程分支；以及没有上游时的修复框。 */
import { useMemo, useState } from 'react';
import { rpc } from '@/api/client';
import type { RepoInfo, Root } from '@/api/contract';
import { tr } from '@/i18n';
import type { DialogProps } from '@/state/dialogs';
import { getSettings } from '@/state/settings';
import { Checkbox, ComboBox, Dialog, RadioGroup, Select } from '@/ui';
import type { UpdateMethod } from './update';
import './sync.css';

const methods = () => [
  { value: 'merge' as const, label: tr('Merge incoming changes into the current branch', '将传入更改合并到当前分支') },
  { value: 'rebase' as const, label: tr('Rebase the current branch on top of incoming changes', '将当前分支变基到传入更改之上') },
];

export type UpdateChoice = { method: UpdateMethod; dontShow: boolean } | 'reset';

export function UpdateDialog({ close, canReset, dontShow: initial }: DialogProps<UpdateChoice> & { canReset: boolean; dontShow: boolean }) {
  const [method, setMethod] = useState<UpdateMethod>(getSettings().git.updateMethod);
  const [dontShow, setDontShow] = useState(initial);
  return (
    <Dialog
      title={tr('Update Project', '更新项目')}
      width={480}
      onOk={() => close({ method, dontShow })}
      leftButtons={canReset ? [{ text: tr('Reset to the Remote Branch', '重置到远程分支'), run: () => close('reset') }] : undefined}
    >
      <RadioGroup value={method} onChange={setMethod} options={methods()} />
      <div className="sync-gap">
        <Checkbox checked={dontShow} onChange={setDontShow}>{tr("Don't show again", '不再显示')}</Checkbox>
      </div>
    </Dialog>
  );
}

export interface TrackedChoice {
  root: Root;
  remote: string;
  branch: string;
  setUpstream: boolean;
  method: UpdateMethod;
}

/** 当前分支没有可用上游的仓库才需要出现在这里。 */
export function FixTrackedDialog({ close, repos, root: initial }: DialogProps<TrackedChoice> & { repos: RepoInfo[]; root: Root }) {
  const [root, setRoot] = useState(initial);
  const repo = repos.find((r) => r.root === root)!;
  const remoteOf = (r: RepoInfo) => (r.remotes.find((x) => x.name === 'origin') ?? r.remotes[0])?.name ?? '';
  const sameName = (r: RepoInfo, remote: string) => r.remoteBranches.find((b) => b.remote === remote && b.shortName === r.branch)?.shortName ?? '';
  const [remote, setRemote] = useState(() => remoteOf(repo));
  const [branch, setBranch] = useState(() => sameName(repo, remoteOf(repo)));
  const [setUpstream, setSetUpstream] = useState(true);
  const [method, setMethod] = useState<UpdateMethod>(getSettings().git.updateMethod);
  const [tried, setTried] = useState(false);
  const branches = useMemo(() => repo.remoteBranches.filter((b) => b.remote === remote).map((b) => b.shortName), [repo, remote]);
  const error = !branch.trim()
    ? tr('The branch to pull from should be selected.', '请选择要拉取的分支。')
    : !branches.includes(branch.trim())
      ? tr('There is no matching branch.', '没有匹配的分支。')
      : undefined;
  const pick = (next: Root) => {
    const r = repos.find((x) => x.root === next)!;
    setRoot(next);
    setRemote(remoteOf(r));
    setBranch(sameName(r, remoteOf(r)));
  };
  return (
    <Dialog
      title={tr('Update', '更新')}
      width={520}
      okText={tr('Update', '更新')}
      onOk={() => (error ? setTried(true) : close({ root, remote, branch: branch.trim(), setUpstream, method }))}
    >
      <div className="sync-row">
        {repos.length > 1 && <Select value={root} onChange={pick} options={repos.map((r) => ({ value: r.root, label: r.name }))} aria-label={tr('Repository', '仓库')} />}
        <Select
          value={remote}
          onChange={(v) => (setRemote(v), setBranch(sameName(repo, v)))}
          options={repo.remotes.map((r) => ({ value: r.name, label: r.name }))}
          aria-label={tr('Remote', '远程')}
        />
        <ComboBox
          className="sync-grow"
          value={branch}
          onChange={setBranch}
          options={branches}
          autoFocus
          placeholder={tr('Specify branch', '指定分支')}
          error={(tried && error) || undefined}
          emptyText={tr('No branches', '没有分支')}
          aria-label={tr('Branch', '分支')}
        />
      </div>
      <div className="sync-gap">
        <Checkbox checked={setUpstream} onChange={setSetUpstream}>{tr('Set as tracked branch', '设为跟踪分支')}</Checkbox>
      </div>
      <div className="sync-gap">
        <RadioGroup value={method} onChange={setMethod} options={methods()} />
      </div>
    </Dialog>
  );
}

/** 本地分支与远程一致：等同 git checkout -B <local> <remote> --force。 */
export function resetToRemote(root: Root, branch: string, upstream: string, taskId: string) {
  return rpc('branch.create', { roots: [root], name: branch, start: upstream, checkout: true, overwrite: true, mode: 'force', taskId });
}
