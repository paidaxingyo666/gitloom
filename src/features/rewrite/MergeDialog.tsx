/** `Git | Merge…` 对话框。 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { rpc } from '@/api/client';
import type { RepoInfo, Root } from '@/api/contract';
import { tr } from '@/i18n';
import type { DialogProps } from '@/state/dialogs';
import { currentProject, useProject } from '@/state/project';
import { getSettings, setUiState } from '@/state/settings';
import { ComboBox, Dialog, TextArea } from '@/ui';
import { CmdLabel, CmdRepo, OptionChips, OptionsLink, flexField, refOptions } from './cmdLine';
import { MERGE_OPTIONS, restoreOptions, toggled } from './options';
import type { MergeOption } from './options';

export interface MergeChoice {
  root: Root;
  ref: string;
  options: MergeOption[];
  message?: string;
}

interface Saved {
  branch?: string;
  options?: string[];
}
const savedKey = () => `rewrite.merge:${currentProject().id}`;
const names = (r: RepoInfo) => refOptions(r, ['local', 'remote']).map((o) => (typeof o === 'string' ? o : o.value));

function defaultBranch(r: RepoInfo, saved?: string): string {
  const all = names(r);
  const tracked = r.localBranches.find((b) => b.name === r.branch)?.tracking?.upstream;
  return [saved, tracked].find((b) => b && all.includes(b)) ?? all[0] ?? '';
}

/** 与同名标签区分的完整引用名。 */
const fullRef = (r: RepoInfo, name: string) => (r.localBranches.some((b) => b.name === name) ? `refs/heads/${name}` : `refs/remotes/${name}`);

export function MergeDialog({ root: initial, close }: { root: Root } & DialogProps<MergeChoice>) {
  const repos = useProject((s) => s.repos);
  const [saved] = useState(() => (getSettings().ui[savedKey()] ?? {}) as Saved);
  const [root, setRoot] = useState(initial);
  const repo = repos.find((r) => r.root === root);
  const [branch, setBranch] = useState(() => (repo ? defaultBranch(repo, saved.branch) : ''));
  const [options, setOptions] = useState(() => restoreOptions(MERGE_OPTIONS, saved.options));
  const [message, setMessage] = useState('');
  const [merged, setMerged] = useState<string | null>(null);
  /** 进行中的“是否已合并”查询；确定时要等它，否则刚打开就点会放过已合并的分支。 */
  const query = useRef<Promise<boolean>>(Promise.resolve(false));
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const items = useMemo(() => refOptions(repo, ['local', 'remote']), [repo]);
  const known = !!repo && names(repo).includes(branch);

  const target = repo && known ? fullRef(repo, branch) : null;
  const head = repo?.head;
  useEffect(() => {
    setMerged(null);
    query.current = Promise.resolve(false);
    if (!target) return;
    let alive = true;
    // 查询失败时不拦截，由 git 自己报告结果。
    query.current = rpc('branch.compare', { root, a: 'HEAD', b: target }).then((r) => r.onlyInB === 0, () => false);
    void query.current.then((yes) => alive && yes && setMerged(branch));
    return () => {
      alive = false;
    };
  }, [root, target, head, branch]);

  const error = !branch.trim()
    ? tr('The merge branch should be selected.', '请选择要合并的分支。')
    : !known
      ? tr('There is no matching branch.', '没有匹配的分支。')
      : merged === branch
        ? tr(`Branch '${branch}' is already merged`, `分支“${branch}”已合并`)
        : undefined;

  const toggle = (id: MergeOption) => {
    const next = toggled(options, id);
    setOptions(next);
    if (id !== '-m') return;
    if (next.has('-m')) requestAnimationFrame(() => area.current?.focus());
    else setMessage('');
  };
  const ok = async () => {
    setChecked(true);
    if (error || !repo || busy) return;
    setBusy(true);
    const already = await query.current;
    setBusy(false);
    if (already) return;
    setUiState(savedKey(), { branch, options: [...options] } satisfies Saved);
    close({ root, ref: branch, options: MERGE_OPTIONS.map((o) => o.id).filter((o) => o !== '-m' && options.has(o)), message: options.has('-m') && message.trim() ? message : undefined });
  };

  return (
    <Dialog
      title={repo?.branch ? tr(`Merge into ${repo.branch}`, `合并到 ${repo.branch}`) : tr('Merge Changes', '合并更改')}
      okText={tr('Merge', '合并')}
      onOk={() => void ok()}
      okDisabled={busy || (!!error && (checked || merged === branch))}
      width={620}
      minWidth={480}
      className="rewrite-cmd-dialog"
      footerLeft={<OptionsLink title={tr('Add Merge Options', '添加合并选项')} options={MERGE_OPTIONS} selected={options} onToggle={toggle} />}
    >
      <div className="rewrite-cmd">
        <div className="rewrite-cmd-line">
          <CmdRepo
            repos={repos}
            value={root}
            onChange={(r) => {
              setRoot(r);
              const next = repos.find((x) => x.root === r);
              setBranch(next ? defaultBranch(next, branch) : '');
            }}
          />
          <CmdLabel width={100}>git merge</CmdLabel>
          <ComboBox
            autoFocus
            selectOnFocus
            mono
            style={flexField(300)}
            aria-label={tr('Branch to merge', '要合并的分支')}
            placeholder={tr('Specify branch', '指定分支')}
            emptyText={tr('No branches', '没有分支')}
            options={items}
            value={branch}
            onChange={setBranch}
            error={checked || merged === branch ? error : undefined}
          />
        </div>
        {options.has('-m') && (
          <label className="rewrite-cmd-message">
            <span>{tr('Commit message:', '提交消息：')}</span>
            <TextArea ref={area} value={message} onChange={setMessage} rows={4} aria-label={tr('Commit message:', '提交消息：')} />
          </label>
        )}
        <OptionChips options={MERGE_OPTIONS} selected={options} onRemove={toggle} />
      </div>
    </Dialog>
  );
}
