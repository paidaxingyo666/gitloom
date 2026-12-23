/** `Git Reset` 对话框；菜单 Reset HEAD… 复用它，并可输入目标、没有 Keep。 */
import { useRef, useState } from 'react';
import { rpc, toRpcError } from '@/api/client';
import type { CommitDetails, Root } from '@/api/contract';
import { tr } from '@/i18n';
import type { DialogProps } from '@/state/dialogs';
import { useProject } from '@/state/project';
import { useUiState } from '@/state/settings';
import { Button, Dialog, RadioGroup, Select, TextField } from '@/ui';
import { Mnemonic, useMnemonics } from './cmdLine';
import { branchText, isMulti, repoName, short } from './common';

export type ResetMode = 'soft' | 'mixed' | 'hard' | 'keep';

export interface ResetChoice {
  items: { root: Root; target: string }[];
  mode: ResetMode;
}

const MODES: ResetMode[] = ['soft', 'mixed', 'hard', 'keep'];

const cut = (s: string) => (s.length > 40 ? `${s.slice(0, 40)}…` : s);

export function ResetDialog({ root: initial, commits, close }: { root: Root; /** 每个仓库一个目标；缺省为 Reset HEAD：目标可编辑。 */ commits?: CommitDetails[] } & DialogProps<ResetChoice>) {
  const repos = useProject((s) => s.repos);
  const [root, setRoot] = useState(initial);
  const [saved, setSaved] = useUiState<ResetMode>(commits ? 'rewrite.resetMode' : 'rewrite.resetHeadMode', 'mixed');
  const [mode, setMode] = useState<ResetMode>(!commits && saved === 'keep' ? 'mixed' : MODES.includes(saved) ? saved : 'mixed');
  const [target, setTarget] = useState('HEAD');
  const [check, setCheck] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const modes = commits ? MODES : (['mixed', 'soft', 'hard'] as ResetMode[]);
  const pick = (m: ResetMode) => () => {
    const radio = body.current?.querySelectorAll<HTMLInputElement>('input[type=radio]')[modes.indexOf(m)];
    if (!radio) return;
    setMode(m);
    radio.focus();
  };
  useMnemonics(body, { S: pick('soft'), M: pick('mixed'), H: pick('hard'), K: pick('keep') });

  const validate = async (): Promise<string | null> => {
    setBusy(true);
    try {
      const hash = await rpc('repo.resolve', { root, rev: `${target.trim()}^{commit}` });
      if (!hash) {
        setCheck({ ok: false, text: tr(`'${target.trim()}' is not a valid revision`, `“${target.trim()}”不是有效的版本`) });
        return null;
      }
      const [d] = await rpc('log.details', { commits: [{ root, hash }] });
      setCheck({ ok: true, text: d ? `${short(hash)} "${cut(d.subject)}"` : short(hash) });
      return hash;
    } catch (e) {
      setCheck({ ok: false, text: toRpcError(e).message });
      return null;
    } finally {
      setBusy(false);
    }
  };
  const ok = async () => {
    let items = commits?.map((c) => ({ root: c.root, target: c.hash }));
    if (!items) {
      const hash = await validate();
      if (!hash) return;
      items = [{ root, target: hash }];
    }
    setSaved(mode);
    close({ items, mode });
  };

  const label: Record<ResetMode, [string, string, string]> = {
    soft: [tr('Soft', '软重置'), 'S', tr("Files won't change, differences will be staged for commit.", '文件不变，差异会暂存以待提交。')],
    mixed: [tr('Mixed', '混合重置'), 'M', tr("Files won't change, differences won't be staged.", '文件不变，差异不会暂存。')],
    hard: [tr('Hard', '硬重置'), 'H', tr('Files will be reverted to the state of the selected commit.\nWarning: any local changes will be lost.', '文件会恢复到所选提交的状态。\n警告：所有本地更改都会丢失。')],
    keep: [tr('Keep', '保留'), 'K', tr('Files will be reverted to the state of the selected commit,\nbut local changes will be kept intact.', '文件会恢复到所选提交的状态，\n但会保留本地更改。')],
  };

  return (
    <Dialog title={commits ? tr('Git Reset', 'Git 重置') : tr('Reset Head', '重置 HEAD')} okText={tr('Reset', '重置')} onOk={() => void ok()} okDisabled={!commits && (!target.trim() || busy)} width={490} className="rewrite-reset">
      <div ref={body} className="rewrite-reset-body">
        {commits ? (
          <>
            {commits.map((c) => (
              <div key={c.root} className="rewrite-reset-target">
                {branchText(c.root)}
                {isMulti() && tr(` in ${repoName(c.root)}`, `（${repoName(c.root)}）`)} {'->'} <span className="mono">{short(c.hash)}</span> {tr(`"${cut(c.subject)}" by ${c.author.name}`, `“${cut(c.subject)}”，作者 ${c.author.name}`)}
              </div>
            ))}
            <div className="rewrite-reset-text">
              {tr('This will reset the current branch head to the selected commit,\nand update the working tree and the index according to the selected mode:', '这会把当前分支的 HEAD 重置到所选提交，\n并按所选模式更新工作树与暂存区：')}
            </div>
          </>
        ) : (
          <div className="rewrite-form">
            <span>{tr('Git Root:', 'Git 根：')}</span>
            <Select aria-label={tr('Git Root:', 'Git 根：')} value={root} onChange={(r) => (setRoot(r), setCheck(null))} options={repos.map((r) => ({ value: r.root, label: r.name }))} />
            <span>{tr('Current Branch:', '当前分支：')}</span>
            <span className="ellipsis">{branchText(root)}</span>
            <span>{tr('To Commit:', '到提交：')}</span>
            <span className="rewrite-reset-to">
              <TextField autoFocus selectOnFocus mono value={target} aria-label={tr('To Commit:', '到提交：')} error={check && !check.ok ? check.text : undefined} onChange={(v) => (setTarget(v), setCheck(null))} />
              <Button disabled={!target.trim() || busy} onClick={() => void validate()}>
                {tr('Validate', '校验')}
              </Button>
            </span>
            {check?.ok && (
              <>
                <span />
                <span className="rewrite-reset-ok ellipsis">{check.text}</span>
              </>
            )}
            <span>{tr('Reset Type:', '重置类型：')}</span>
          </div>
        )}
        <RadioGroup
          label={tr('Reset Type:', '重置类型：')}
          autoFocus={!!commits}
          value={mode}
          onChange={setMode}
          options={modes.map((m) => ({ value: m, label: <Mnemonic text={label[m][0]} letter={label[m][1]} />, comment: label[m][2] }))}
        />
      </div>
    </Dialog>
  );
}
