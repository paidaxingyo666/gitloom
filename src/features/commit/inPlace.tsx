/** 就地提交单个块：只提交这一块，提交窗口的消息、勾选与 changelist 注释都不受影响。 */
import { useRef, useState } from 'react';
import { create } from 'zustand';
import { rpc, toRpcError } from '@/api/client';
import type { ChangeHunk, FileId } from '@/api/contract';
import { tr } from '@/i18n';
import { fileKey, reloadChanges, useChanges } from '@/state/changes';
import { useProject } from '@/state/project';
import { type Anchor, Button, Checkbox, Popup, TextArea, isIme, openOverlay } from '@/ui';
import { formatShortcut } from '@/actions/registry';
import { useAmend } from './amend';
import { runChecks } from './checks';
import { canCommit, execute, useFlow } from './commitFlow';
import { isCurrentProject, projectId } from './common';
import { type PartialSelection, setFileSelection, useInclusion } from './inclusion';
import { linesOf, rebaseLines, toSelection } from './lines';
import { flushDraft, freezeMessage, saveDraft, useCommitInfo } from './message';
import { commitOptions } from './options';

export interface HunkTarget {
  file: FileId;
  listId: string;
  hunk: Pick<ChangeHunk, 'base' | 'work'>;
  /** 计算 hunk 时的工作区内容。 */
  workHash: string;
}

/** 未提交的消息留到下次打开；提交成功后清空。 */
const useDraft = create<{ text: string; amend: boolean }>(() => ({ text: '', amend: false }));
useProject.subscribe((s, prev) => s.project?.id !== prev.project?.id && useDraft.setState({ text: '', amend: false }));

/** 失败时返回要显示的原因；skippable 表示再次提交会跳过这些检查。 */
type Outcome = { ok: true } | { ok: false; error?: string; skippable?: boolean };

async function commitHunk({ file, listId, hunk, workHash }: HunkTarget, message: string, amend: boolean, skipEarly: boolean): Promise<Outcome> {
  if (!canCommit()) return { ok: false, error: tr('Another commit is in progress', '正在进行另一个提交') };
  useFlow.setState({ phase: 'checks', taskId: null, error: null, failures: [], skipEarly: false });
  const project = projectId();
  const left = () => !isCurrentProject(project);
  const wasFrozen = useAmend.getState().on;
  // 提交之后要恢复列表注释，先让最近输入的草稿也写进去。
  const drafted = flushDraft();
  freezeMessage(true);
  try {
    await drafted;
    await reloadChanges(true);
    const lists = useChanges.getState().snapshot?.changelists ?? [];
    const comments = lists.map((l) => ({ id: l.id, comment: l.comment }));
    const change = lists.find((l) => l.id === listId)?.changes.find((c) => fileKey(c) === fileKey(file));
    const before = await rpc('changes.hunks', { project, file });
    if (left()) return { ok: false };
    if (!change || before.workHash !== workHash) return { ok: false, error: tr('The file was modified. Review the change and try again.', '文件已被修改，请核对后重试。') };
    const items = [{ root: file.root, path: file.path, ...(change.oldPath ? { oldPath: change.oldPath } : null), selection: toSelection(linesOf([hunk]), workHash) }];
    const options = commitOptions(amend, undefined);
    const checks = await runChecks(project, items, options, { skipEarly, staged: false });
    if (checks.result === 'stopped' || left()) return { ok: false };
    if (checks.result === 'failed') return { ok: false, error: checks.failures.map((f) => f.text).join('\n'), skippable: true };
    const partial = lists.map((l) => [l.id, useInclusion.getState().partial.get(`${l.id}\u0000${fileKey(file)}`)] as const).filter((x): x is [string, PartialSelection] => !!x[1]);
    const ok = await execute(project, { items, roots: [file.root], commitAll: false, error: null }, message, options, { inPlace: true }).finally(async () => {
      if (left()) return;
      // 后端把消息写进了 changelist 注释，那里存的是提交窗口的草稿。
      await reloadChanges(true);
      for (const c of comments) await saveDraft(c.id, c.comment);
    });
    if (!ok) return { ok: false, error: tr('Commit failed. See the notification for details.', '提交失败，详情见通知。') };
    if (partial.length && !left()) {
      // 基准变成了新的提交，其余部分勾选的旧侧行号要跟着平移。
      const [after, work] = await Promise.all([rpc('changes.hunks', { project, file }), rpc('content.load', { ref: { kind: 'worktree', ...file } })]);
      if (after.workHash === workHash && work.hash === workHash)
        for (const [id, sel] of partial) setFileSelection(id, file, rebaseLines(sel, before.hunks, after.hunks.filter((h) => h.changelistId === id)), { ...after, workText: work.text });
    }
    return { ok: true };
  } catch (e) {
    const err = toRpcError(e);
    return { ok: false, error: err.canceled ? undefined : err.code === 'staleSelection' ? tr('The file was modified. Review the change and try again.', '文件已被修改，请核对后重试。') : err.message };
  } finally {
    useFlow.setState({ phase: 'idle', taskId: null });
    if (!wasFrozen) freezeMessage(false);
  }
}

function HunkCommit({ target, anchor, close }: { target: HunkTarget; anchor: Anchor; close: () => void }) {
  const { text, amend } = useDraft();
  const last = useCommitInfo((s) => s.info?.roots.find((r) => r.root === target.file.root)?.lastCommit);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ error?: string; skippable?: boolean } | null>(null);
  const typed = useRef('');
  const area = useRef<HTMLTextAreaElement>(null);
  const ready = !busy && !!text.trim();
  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    const r = await commitHunk(target, text, amend, !!failure?.skippable);
    setBusy(false);
    if (!r.ok) return setFailure(r);
    useDraft.setState({ text: '', amend: false });
    close();
  };
  const toggleAmend = (on: boolean) => {
    const original = last!.message.replace(/\n+$/, '');
    if (on) typed.current = text;
    // 修正时默认沿用原消息；改过的内容不覆盖。
    useDraft.setState({ amend: on, text: on ? (text.trim() ? text : original) : text === original ? typed.current : text });
    area.current?.focus();
  };
  return (
    <Popup anchor={anchor} gap={4} onClose={close} className="cmt-hunk" role="dialog" aria-label={tr('Commit This Change', '提交此更改')} closeOnWindowBlur={false}>
      <TextArea
        ref={area}
        autoFocus
        mono
        rows={2}
        maxRows={6}
        readOnly={busy}
        value={text}
        placeholder={tr('Commit this change', '提交此更改')}
        aria-label={tr('Commit message', '提交消息')}
        onChange={(v) => {
          useDraft.setState({ text: v });
          setFailure(null);
        }}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || isIme(e.nativeEvent)) return;
          e.preventDefault();
          e.stopPropagation();
          void submit();
        }}
      />
      {failure?.error && (
        <div className="cmt-error cmt-hunk-error" role="alert">
          {failure.error}
        </div>
      )}
      <div className="cmt-hunk-row">
        <Checkbox checked={amend} disabled={!last || busy} onChange={toggleAmend}>
          {tr('Amend', '修正')}
        </Checkbox>
        <span className="cmt-gap" />
        <Button variant="primary" disabled={!ready} onClick={() => void submit()} tooltip={tr('Commit this change only', '只提交此更改')} shortcut={formatShortcut('Mod+Enter')}>
          {failure?.skippable ? tr('Commit Anyway', '仍然提交') : amend ? tr('Amend Commit', '修正提交') : tr('Commit', '提交')}
        </Button>
      </div>
    </Popup>
  );
}

export const openHunkCommit = (target: HunkTarget, anchor: Anchor) => void openOverlay((close) => <HunkCommit target={target} anchor={anchor} close={close} />);
