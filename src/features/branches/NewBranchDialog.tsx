/** 新建、签出为、重命名分支共用的名称对话框。 */
import { useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { rpc } from '@/api/client';
import type { Root } from '@/api/contract';
import { tr } from '@/i18n';
import { isMac, isWindows } from '@/platform';
import { openDialog } from '@/state/dialogs';
import type { DialogProps } from '@/state/dialogs';
import { useProject } from '@/state/project';
import { getSettings } from '@/state/settings';
import { Checkbox, ComboBox, Dialog, Icon, Select } from '@/ui';
import './branches.css';
import { validateBranchName } from './nameValidation';
import type { NameOperation } from './nameValidation';
import { cleanBranchName, cleanOnTyping, directoriesOf } from './names';

export interface NewBranchOptions {
  roots: Root[];
  title: string;
  name: string;
  operation: NameOperation;
  showCheckout?: boolean;
  showOverwrite?: boolean;
  showUnsetUpstream?: boolean;
  /** 不允许改选仓库。 */
  fixedRoots?: boolean;
}

export interface NewBranchResult {
  name: string;
  roots: Root[];
  checkout: boolean;
  overwrite: boolean;
  unsetUpstream: boolean;
}

const ALL = '';

function NewBranchDialog({ close, ...o }: NewBranchOptions & DialogProps<NewBranchResult>) {
  const repos = useProject((s) => s.repos);
  const [text, setText] = useState(o.name);
  const [root, setRoot] = useState(o.roots.length >= repos.length ? ALL : (o.roots[0] ?? ALL));
  const [checkout, setCheckout] = useState(true);
  const [overwrite, setOverwrite] = useState(false);
  const [unsetUpstream, setUnsetUpstream] = useState(false);
  /** typed：改动过；applied：点过确定，此后空名也报错。 */
  const [stage, setStage] = useState<'initial' | 'typed' | 'applied'>('initial');
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const caret = useRef<number | null>(null);
  const composing = useRef(false);

  const pickRoots = repos.length > 1 && o.operation !== 'rename' && !o.fixedRoots;
  const targets = useMemo(() => {
    const roots = pickRoots ? (root === ALL ? repos.map((r) => r.root) : [root]) : o.roots;
    return repos.filter((r) => roots.includes(r.root));
  }, [repos, root, pickRoots, o.roots]);
  const suggestions = useMemo(() => {
    const locals = targets.flatMap((r) => r.localBranches.map((b) => b.name));
    const remotes = targets.flatMap((r) => r.remoteBranches.map((b) => b.shortName));
    const dirs = (names: string[]) => [...directoriesOf(names)].map((d) => `${d}/`);
    return { typed: dirs(locals), all: [...new Set([...locals, ...remotes, ...dirs(locals), ...dirs(remotes)])].sort() };
  }, [targets]);

  const name = cleanBranchName(text);
  const exists = targets.some((r) => r.localBranches.some((b) => b.name === name));
  const check = (onApply: boolean) =>
    validateBranchName({
      text, repos: targets, operation: o.operation, overwrite: overwrite && exists, canOverwrite: !!o.showOverwrite, allowPartial: o.operation !== 'rename', onApply,
      oldName: o.operation === 'rename' && cleanBranchName(o.name) !== name ? o.name : undefined, ignoreCase: isMac || isWindows,
    });
  const issue = stage === 'initial' ? null : check(stage === 'applied');
  const message = issue && issue.lines.map((l, i) => <div key={i}>{l}</div>);

  const change = (v: string) => {
    setStage((s) => (s === 'initial' ? 'typed' : s));
    setRemoteError(null);
    if (composing.current) return setText(v);
    const cleaned = cleanOnTyping(v);
    if (cleaned !== v) caret.current = cleanOnTyping(v.slice(0, input.current?.selectionStart ?? v.length)).length;
    setText(cleaned);
    // 键入的字符整个被清掉时 text 不变，也要重渲染一次来还原光标。
    refresh();
  };
  useLayoutEffect(() => {
    if (caret.current === null) return;
    input.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  });

  const ok = async () => {
    if (busy) return;
    if (check(true)?.level === 'error') {
      setStage('applied');
      // 错误说明随输入框焦点显示。
      input.current?.focus();
      return;
    }
    setBusy(true);
    try {
      const v = await rpc('branch.validateName', { roots: targets.map((r) => r.root), name });
      if (!v.valid) {
        setRemoteError(tr(`Invalid branch name: ${name}`, `分支名称无效：${name}`));
        input.current?.focus();
        return;
      }
      close({ name, roots: targets.map((r) => r.root), checkout: o.showCheckout ? checkout : true, overwrite: overwrite && exists, unsetUpstream });
    } catch (e) {
      setRemoteError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const okText = { create: tr('Create', '创建'), checkout: tr('Checkout', '签出'), rename: tr('Rename', '重命名') }[o.operation];
  const diverge = pickRoots && root !== ALL && o.roots.length >= repos.length && getSettings().git.syncBranches;
  return (
    <Dialog title={o.title} width={480} okText={okText} onOk={() => void ok()} context="newBranch">
      <div className="br-grid" data-testid="new-branch">
        <label htmlFor="br-name">{tr('Branch Name:', '分支名称:')}</label>
        <ComboBox
          id="br-name"
          ref={input}
          value={text}
          onChange={change}
          options={(q) => Promise.resolve(q ? suggestions.typed : suggestions.all)}
          autoFocus
          selectOnFocus
          error={remoteError ?? (issue?.level === 'error' && message)}
          warning={issue?.level === 'warning' && message}
          onCompositionStart={() => (composing.current = true)}
          onCompositionEnd={(e) => {
            composing.current = false;
            change(e.currentTarget.value);
          }}
          onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
            // Ctrl+Space 显式补全：列出全部分支与目录。
            if (e.key !== ' ' || !e.ctrlKey) return;
            e.preventDefault();
            e.currentTarget.closest('.field')?.querySelector<HTMLElement>('.select-arrow')?.click();
          }}
        />
        {pickRoots && (
          <>
            <span>{tr('Root:', '根:')}</span>
            <Select
              value={root}
              onChange={setRoot}
              aria-label={tr('Root:', '根:')}
              options={[{ value: ALL, label: tr('All', '全部') }, ...repos.map((r) => ({ value: r.root, label: r.name, trailing: r.branch ?? undefined }))]}
            />
          </>
        )}
        {(o.showCheckout || o.showOverwrite || o.showUnsetUpstream) && (
          <div className="br-wide br-checks">
            {o.showCheckout && <Checkbox checked={checkout} onChange={setCheckout}>{tr('Checkout branch', '签出分支')}</Checkbox>}
            {o.showOverwrite && (
              <Checkbox checked={overwrite && exists} disabled={!exists} onChange={setOverwrite}>{tr('Overwrite existing branch', '覆盖现有分支')}</Checkbox>
            )}
            {o.showUnsetUpstream && <Checkbox checked={unsetUpstream} onChange={setUnsetUpstream}>{tr('Unset upstream branch', '取消设置上游分支')}</Checkbox>}
          </div>
        )}
        {diverge && (
          <div className="br-wide br-warn">
            <Icon name="statusWarning" />
            <span>
              {tr(
                'The roots will be on different branches. Some branch operations will not be executed on all roots simultaneously.',
                '各根将位于不同分支，部分分支操作将不会在所有根上同时执行。',
              )}
            </span>
          </div>
        )}
      </div>
    </Dialog>
  );
}

export const askNewBranch = async (o: NewBranchOptions): Promise<NewBranchResult | null> => (await openDialog(NewBranchDialog, o)) ?? null;
