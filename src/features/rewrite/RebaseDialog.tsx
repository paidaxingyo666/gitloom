/** `Git | Rebase…` 对话框。 */
import { useMemo, useRef, useState } from 'react';
import { rpc, toRpcError } from '@/api/client';
import type { RebaseOptions, RepoInfo, Root } from '@/api/contract';
import { tr } from '@/i18n';
import type { DialogProps } from '@/state/dialogs';
import { currentProject, useProject } from '@/state/project';
import { getSettings, setUiState } from '@/state/settings';
import { ComboBox, Dialog, IconButton, Link, Popup } from '@/ui';
import { CmdLabel, CmdRepo, OptionChips, OptionsLink, flexField, refOptions } from './cmdLine';
import { REBASE_CHIPS, REBASE_OPTIONS, restoreOptions, toggled } from './options';
import type { RebaseOption } from './options';

export interface RebaseChoice {
  root: Root;
  options: RebaseOptions;
  interactive: boolean;
}

interface Saved {
  base?: string;
  flags?: string[];
}
const savedKey = () => `rewrite.rebase:${currentProject().id}`;

const isRef = (r: RepoInfo | undefined, name: string) =>
  !!r && (r.localBranches.some((b) => b.name === name) || r.remoteBranches.some((b) => b.name === name) || r.tags.some((t) => t.name === name));

type Field = 'main' | 'old' | 'branch';

export function RebaseDialog({ root: initial, initialBase, close }: { root: Root; initialBase?: string } & DialogProps<RebaseChoice>) {
  const repos = useProject((s) => s.repos);
  const [saved] = useState(() => (getSettings().ui[savedKey()] ?? {}) as Saved);
  const [root, setRoot] = useState(initial);
  const repo = repos.find((r) => r.root === root);
  const [on, setOn] = useState(() => restoreOptions<RebaseOption>(REBASE_CHIPS, saved.flags));
  /** 主框：未选 --onto 时是 upstream，选了则是 new base，因此切换 --onto 时值不用搬动。 */
  const [main, setMain] = useState(initialBase ?? '');
  const [old, setOld] = useState('');
  const [branch, setBranch] = useState('');
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
  const [busy, setBusy] = useState(false);
  const [help, setHelp] = useState(false);
  const helpRef = useRef<HTMLButtonElement>(null);
  const all = useMemo(() => refOptions(repo), [repo]);
  const locals = useMemo(() => refOptions(repo, ['local']), [repo]);

  const onto = on.has('--onto');
  const useRoot = on.has('--root');
  const switching = on.has('branch');
  const branchOnTop = switching && !onto && repos.length < 2;

  const missing = (): Partial<Record<Field, string>> => {
    const e: Partial<Record<Field, string>> = {};
    if (!main.trim() && !useRoot) e.main = tr('Select a new base', '选择新基底');
    if (onto && !useRoot && !old.trim()) e.old = tr('Select an upstream', '选择上游');
    if (switching && !branch.trim()) e.branch = tr('Select a branch to switch to', '选择要切换到的分支');
    else if (switching && !repo?.localBranches.some((b) => b.name === branch.trim())) e.branch = tr(`Branch '${branch.trim()}' does not exist`, `分支“${branch.trim()}”不存在`);
    return e;
  };

  const set = (f: Field, apply: (v: string) => void) => (v: string) => {
    apply(v);
    setErrors((e) => ({ ...e, [f]: undefined }));
  };
  const toggle = (id: RebaseOption) => {
    setErrors({});
    setOn(toggled(on, id));
  };

  const ok = async () => {
    if (busy) return;
    const found = missing();
    if (repo?.state === 'rebasing') found.main = tr('Interactive rebase is already in progress for this Git root', '此 Git 根已有交互式变基正在进行');
    // --root 与 --onto 同用时主框是新基底，单独使用时被禁用。
    const mainUsed = onto || !useRoot;
    const check = async (f: Field, v: string) => {
      if (found[f] || !v || isRef(repo, v)) return;
      if (!(await rpc('repo.resolve', { root, rev: `${v}^{commit}` }))) found[f] = tr('There is no such branch or tag', '没有这样的分支或标签');
    };
    setBusy(true);
    try {
      if (mainUsed) await check('main', main.trim());
      if (onto && !useRoot) await check('old', old.trim());
    } catch (e) {
      found.main = toRpcError(e).message;
    } finally {
      setBusy(false);
    }
    if (Object.values(found).some(Boolean)) return setErrors(found);
    setUiState(savedKey(), { base: main.trim(), flags: REBASE_CHIPS.map((o) => o.id).filter((o) => on.has(o)) } satisfies Saved);
    close({
      root,
      interactive: on.has('--interactive'),
      options: {
        upstream: useRoot ? '' : onto ? old.trim() : main.trim(),
        ...(onto && main.trim() ? { onto: main.trim() } : null),
        ...(switching ? { branch: branch.trim() } : null),
        ...(useRoot ? { root: true } : null),
        ...(on.has('--rebase-merges') ? { rebaseMerges: true } : null),
        ...(on.has('--keep-empty') ? { keepEmpty: true } : null),
        ...(on.has('--update-refs') ? { updateRefs: true } : null),
        ...(on.has('--autosquash') ? { autosquash: true } : null),
      },
    });
  };

  const branchField = (
    <ComboBox
      key="branch"
      mono
      style={flexField(onto ? 220 : 310)}
      aria-label={tr('source branch', '源分支')}
      placeholder={tr('source branch', '源分支')}
      emptyText={tr('No branches', '没有分支')}
      options={locals}
      value={branch}
      onChange={set('branch', setBranch)}
      error={errors.branch}
    />
  );
  const mainText = onto ? tr('new base (branch or hash)', '新基底（分支或哈希）') : tr('branch or hash', '分支或哈希');
  const incomplete = (!main.trim() && !useRoot) || (onto && !useRoot && !old.trim());

  return (
    <Dialog
      title={tr('Rebase', '变基')}
      okText={tr('Rebase', '变基')}
      onOk={() => void ok()}
      okDisabled={busy || incomplete}
      okTooltip={incomplete ? (missing().main ?? missing().old) : undefined}
      width={620}
      minWidth={480}
      className="rewrite-cmd-dialog"
      footerLeft={<OptionsLink title={tr('Add Rebase Options', '添加变基选项')} options={REBASE_OPTIONS} selected={on} onToggle={toggle} />}
    >
      <div className="rewrite-cmd">
        <div className="rewrite-cmd-line">
          <CmdRepo
            repos={repos}
            value={root}
            onChange={(r) => {
              setRoot(r);
              setErrors({});
            }}
          />
          <CmdLabel width={85}>git rebase</CmdLabel>
          {onto && (
            <CmdLabel width={80}>
              --onto
              <IconButton
                ref={helpRef}
                icon="contextHelp"
                size="inline"
                text={tr('Show Git rebase help', '显示 Git 变基帮助')}
                active={help}
                onClick={() => setHelp(!help)}
              />
            </CmdLabel>
          )}
          <ComboBox
            autoFocus
            selectOnFocus
            mono
            style={flexField(370)}
            aria-label={mainText}
            placeholder={mainText}
            disabled={useRoot && !onto}
            options={all}
            value={main}
            onChange={set('main', setMain)}
            error={errors.main}
          />
          {branchOnTop && branchField}
        </div>
        {(onto || (switching && !branchOnTop)) && (
          <div className="rewrite-cmd-line">
            {onto && (
              <ComboBox
                mono
                style={flexField(280)}
                aria-label={tr('old base (branch or hash)', '旧基底（分支或哈希）')}
                placeholder={tr('old base (branch or hash)', '旧基底（分支或哈希）')}
                disabled={useRoot}
                options={all}
                value={old}
                onChange={set('old', setOld)}
                error={errors.old}
              />
            )}
            {switching && !branchOnTop && branchField}
          </div>
        )}
        <OptionChips options={REBASE_CHIPS} selected={on} onRemove={toggle} />
      </div>
      {help && (
        <Popup anchor={helpRef} gap={4} className="rewrite-help" aria-label={tr('Show Git rebase help', '显示 Git 变基帮助')} onClose={() => setHelp(false)}>
          <div>{tr('Rebase a branch based on one branch to another:', '把基于某分支的分支变基到另一分支：')}</div>
          <OntoPicture />
          <Link href="https://git-scm.com/docs/git-rebase">{tr('git rebase on git-scm.com', 'git-scm.com 上的 git rebase')}</Link>
        </Popup>
      )}
    </Dialog>
  );
}

/** 供打开对话框前读取：上次使用的目标若仍可解析则预填。 */
export async function rememberedBase(root: Root): Promise<string | undefined> {
  const { base } = (getSettings().ui[savedKey()] ?? {}) as Saved;
  if (!base) return undefined;
  return (await rpc('repo.resolve', { root, rev: `${base}^{commit}` }).catch(() => null)) ? base : undefined;
}

/** `git rebase --onto main server client`：client 上的提交从 server 移到 main。 */
function OntoPicture() {
  const dot = (x: number, y: number, c: string, hollow = false) => <circle key={`${x},${y}`} cx={x} cy={y} r={4.5} fill={hollow ? 'none' : c} stroke={c} strokeWidth={1.5} strokeDasharray={hollow ? '2 2' : undefined} />;
  const label = (x: number, y: number, s: string, c: string) => (
    <text x={x} y={y} fontSize={11} fill={c}>
      {s}
    </text>
  );
  const main = 'var(--link)';
  const server = 'var(--fg-secondary)';
  const client = 'var(--fg-success)';
  return (
    <svg className="rewrite-onto mono" width={274} height={130} viewBox="0 0 274 130" role="img" aria-label="git rebase --onto main server client">
      <g fill="none" strokeWidth={1.5}>
        <path d="M14 64H124" stroke={main} />
        <path d="M50 64L74 92H124" stroke={server} />
        <path d="M100 92L118 116H146" stroke={client} strokeDasharray="3 3" />
        <path d="M124 64L146 32H176" stroke={client} />
      </g>
      {[14, 50, 87, 124].map((x) => dot(x, 64, main))}
      {[74, 100, 124].map((x) => dot(x, 92, server))}
      {[118, 146].map((x) => dot(x, 116, client, true))}
      {[146, 176].map((x) => dot(x, 32, client))}
      {label(134, 68, 'main (new base)', main)}
      {label(134, 96, 'server (old base)', server)}
      {label(186, 36, 'client', client)}
    </svg>
  );
}
