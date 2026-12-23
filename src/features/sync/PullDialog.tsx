/** `Git | Pull…` 对话框：命令行式布局，选项可增删。 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { eventShortcut, formatShortcut } from '@/actions/registry';
import { rpc } from '@/api/client';
import type { RepoInfo, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import type { DialogProps } from '@/state/dialogs';
import { notify, notifyError } from '@/state/notifications';
import { reloadRepos, useProject } from '@/state/project';
import { getSettings, setUiState } from '@/state/settings';
import { runTask } from '@/state/tasks';
import { ComboBox, Dialog, Select, Spinner } from '@/ui';
import { naturalCompare } from '@/ui/list';
import { CmdLabel, CmdRepo, flexField, OptionChips, OptionsLink } from '../rewrite/cmdLine';
import { restoreOptions, toggled } from '../rewrite/options';
import '../rewrite/rewrite.css';
import { errorLines } from './common';
import { trackFetch } from './fetch';
import { PULL_OPTIONS, supportsNoVerify } from './pullOptions';
import type { PullOption } from './pullOptions';

export interface PullChoice {
  root: Root;
  remote: string;
  branch: string;
  options: PullOption[];
}

const SAVED = 'sync.pullOptions';
const REFRESH = isMac ? 'Mod+R' : 'Ctrl+F5';

const tracking = (r: RepoInfo | undefined) => r?.localBranches.find((b) => b.name === r.branch)?.tracking;
/** 跟踪的远程 → origin → 第一个。 */
const defaultRemote = (r: RepoInfo | undefined) => (r?.remotes.find((x) => x.name === tracking(r)?.remote) ?? r?.remotes.find((x) => x.name === 'origin') ?? r?.remotes[0])?.name ?? '';
const branchesOf = (r: RepoInfo | undefined, remote: string) => (r?.remoteBranches ?? []).filter((b) => b.remote === remote).map((b) => b.shortName).sort(naturalCompare);
function defaultBranch(r: RepoInfo | undefined, remote: string): string {
  const all = branchesOf(r, remote);
  const t = tracking(r);
  return [t?.remote === remote ? t.remoteBranch : undefined, r?.branch].find((b) => b && all.includes(b)) ?? '';
}

export function PullDialog({ root: initial, close }: { root: Root } & DialogProps<PullChoice>) {
  const repos = useProject((s) => s.repos);
  const [root, setRoot] = useState(initial);
  const repo = repos.find((r) => r.root === root);
  const [remote, setRemote] = useState(() => defaultRemote(repo));
  const [branch, setBranch] = useState(() => defaultBranch(repo, defaultRemote(repo)));
  const [selected, setSelected] = useState(() => restoreOptions(PULL_OPTIONS, getSettings().ui[SAVED]));
  const [noVerify, setNoVerify] = useState(true);
  const [checked, setChecked] = useState(false);
  const [fetching, setFetching] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const branches = useMemo(() => branchesOf(repo, remote), [repo, remote]);
  const available = useMemo(() => PULL_OPTIONS.filter((o) => noVerify || o.id !== '--no-verify'), [noVerify]);

  useEffect(() => {
    let alive = true;
    rpc('app.info', {}).then((i) => alive && setNoVerify(supportsNoVerify(i.git.version)), () => {});
    return () => {
      alive = false;
    };
  }, []);

  const error = !repo
    ? tr('Select a repository', '请选择仓库')
    : !remote
      ? tr('Select the remote to pull from', '请选择要拉取的远程')
      : !branch.trim()
        ? tr('The branch to pull from should be selected.', '请选择要拉取的分支。')
        : !branches.includes(branch.trim())
          ? tr('There is no matching branch.', '没有匹配的分支。')
          : undefined;

  const pickRepo = (next: Root) => {
    const r = repos.find((x) => x.root === next);
    setRoot(next);
    setRemote(defaultRemote(r));
    setBranch(defaultBranch(r, defaultRemote(r)));
  };
  const refresh = async () => {
    if (!remote || fetching) return;
    const title = tr('Cannot load remote branches', '无法加载远程分支');
    setFetching(true);
    try {
      const r = await trackFetch(() => runTask(tr('Fetching…', '正在获取…'), (taskId) => rpc('sync.fetch', { roots: [root], remote, taskId })));
      if (r.errors.length) notify({ type: 'error', title, content: errorLines(r.errors) });
      await reloadRepos();
    } catch (e) {
      notifyError(title, e);
    } finally {
      setFetching(false);
      field.current?.focus();
    }
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const s = eventShortcut(e.nativeEvent);
    // 浏览器会把这些键当作刷新页面。
    if (s !== REFRESH && s !== 'Mod+F5' && s !== 'F5') return;
    e.preventDefault();
    e.nativeEvent.stopPropagation();
    void refresh();
  };
  const ok = () => {
    setChecked(true);
    if (error) return;
    const options = available.map((o) => o.id).filter((o) => selected.has(o));
    setUiState(SAVED, options);
    close({ root, remote, branch: branch.trim(), options });
  };
  const hint = tr(`Press ${formatShortcut(REFRESH)} to update branches`, `按 ${formatShortcut(REFRESH)} 更新分支`);

  return (
    <Dialog
      title={repo?.branch ? tr(`Pull to ${repo.branch}`, `拉取到 ${repo.branch}`) : tr('Pull', '拉取')}
      okText={tr('Pull', '拉取')}
      onOk={ok}
      okDisabled={!!error && checked}
      width={640}
      minWidth={480}
      className="rewrite-cmd-dialog"
      footerLeft={<OptionsLink title={tr('Add Pull Options', '添加拉取选项')} options={available} selected={selected} onToggle={(id) => setSelected(toggled(selected, id))} />}
    >
      <div className="rewrite-cmd" onKeyDown={onKeyDown}>
        <div className="rewrite-cmd-line">
          <CmdRepo repos={repos} value={root} onChange={pickRepo} />
          <CmdLabel width={85}>git pull</CmdLabel>
          <Select
            className="sync-pull-remote"
            value={remote}
            onChange={(v) => (setRemote(v), setBranch(defaultBranch(repo, v)))}
            options={(repo?.remotes ?? []).map((r) => ({ value: r.name, label: r.name }))}
            placeholder={tr('No remotes', '没有远程')}
            disabled={!repo?.remotes.length}
            aria-label={tr('Remote', '远程')}
          />
          <ComboBox
            ref={field}
            autoFocus
            selectOnFocus
            mono
            style={flexField(250)}
            value={branch}
            onChange={setBranch}
            options={branches}
            placeholder={tr('Specify branch', '指定分支')}
            emptyText={tr('No branches', '没有分支')}
            error={checked ? error : undefined}
            aria-label={tr('Branch to pull from', '要拉取的分支')}
          />
        </div>
        <div className="sync-hint">{fetching ? <><Spinner /> {tr('Fetching…', '正在获取…')}</> : hint}</div>
        <OptionChips options={available} selected={selected} onRemove={(id) => setSelected(toggled(selected, id))} />
      </div>
    </Dialog>
  );
}
