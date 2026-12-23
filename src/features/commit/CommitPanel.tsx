/** 提交面板：修正开关、图例、消息框、检查结果、作者行与按钮。两种模式共用。 */
import { useEffect, useRef, useState } from 'react';
import { shortcutText } from '@/actions/registry';
import { hasService } from '@/app/serviceUtil';
import { useTabActive } from '@/app/toolWindowContext';
import { tr } from '@/i18n';
import { services } from '@/services';
import { useChanges } from '@/state/changes';
import { notifyError } from '@/state/notifications';
import { useProject } from '@/state/project';
import { useSettings, useUiState } from '@/state/settings';
import { useTasks } from '@/state/tasks';
import { ActionLink, Button, Checkbox, Icon, IconButton, Spinner, SplitButton, choose, cx, openExternal, tip } from '@/ui';
import { CommitMessageEditor, type CommitMessageHandle } from '@/ui/editor';
import { useDelayed } from './ChangesView';
import { Legend } from './Legend';
import { amendTargets, canPickTarget, setAmend, useAmend, type AmendTarget } from './amend';
import { cancelCommit, commit, useFlow } from './commitFlow';
import type { CheckFailure } from './checks';
import { focusMessage, oneLine, stagingOn } from './common';
import { completion } from './completion';
import { countLegend } from './groups';
import { isIncluded, useInclusion } from './inclusion';
import { typeMessage, useCommitInfo, useHistory, useMessage } from './message';
import { dateText, setAuthor, useAuthor } from './options';
import { AuthorPopup, HistoryPopup, OptionsPopup } from './panelPopups';
import { usePopups } from './popups';
import { COMMIT_ALL, isCommitAll, useStage } from './stage/store';

function AmendControls() {
  const { on, target, loading } = useAmend();
  const available = useCommitInfo((s) => !!s.info?.roots.some((r) => r.lastCommit));
  const pickable = useProject(canPickTarget);
  const busy = useFlow((s) => s.phase !== 'idle');
  const link = useRef<HTMLSpanElement>(null);
  const pick = async () => {
    const t = await choose<AmendTarget | null>({
      anchor: link,
      placement: 'top-start',
      maxRows: 5,
      minWidth: 280,
      items: async () => {
        try {
          const [head, ...rest] = await amendTargets();
          return [
            { value: null, text: tr('last commit', '上次提交'), bold: true, secondary: head?.subject, checked: !target },
            ...rest.map((c) => ({ value: c, text: c.subject, checked: c.hash === target?.hash })),
          ];
        } catch (e) {
          notifyError(tr('Failed to load commits', '加载提交失败'), e);
          return [];
        }
      },
    });
    if (t !== undefined) await setAmend(true, t);
  };
  return (
    <>
      <Checkbox className="cmt-amend" checked={on} disabled={busy || (!available && !on)} onChange={(v) => void setAmend(v)} tooltip={`${tr('Amend Commit', '修正提交')}  ${shortcutText('commit.amend')}`}>
        {tr('Amend', '修正')}
      </Checkbox>
      {on && pickable && (
        <span ref={link} className="cmt-amend-link">
          <ActionLink disabled={busy || loading} onClick={() => void pick()} {...(target ? { tooltip: target.subject } : null)}>
            {target ? oneLine(target.subject, 20) : tr('last commit', '上次提交')}
            <Icon name="chevronDown" />
          </ActionLink>
        </span>
      )}
    </>
  );
}

function IncludedLegend() {
  const snapshot = useChanges((s) => s.snapshot);
  const included = useInclusion((s) => s.included);
  const partial = useInclusion((s) => s.partial);
  return <Legend counts={countLegend(snapshot, (k) => isIncluded(k, { included, partial }))} />;
}

const PHASE = {
  idle: () => '',
  adding: () => tr('Adding Files to VCS…', '正在将文件添加到 VCS…'),
  checks: () => tr('Running commit checks…', '正在运行提交检查…'),
  committing: () => tr('Committing…', '正在提交…'),
};

function FlowStatus() {
  const { phase, error, failures, taskId } = useFlow();
  const progress = useDelayed(phase !== 'idle', 300);
  const task = useTasks((s) => s.tasks.find((t) => t.id === taskId));
  if (progress && phase !== 'idle')
    return (
      <div className="cmt-status" role="status">
        <Spinner />
        <span className="ellipsis">{task?.canceling ? tr('Canceling…', '正在取消…') : task?.text || PHASE[phase]()}</span>
        {task?.cancellable && !task.canceling && <IconButton size="inline" icon="closeSmall" text={tr('Cancel', '取消')} onClick={cancelCommit} />}
      </div>
    );
  if (error)
    return (
      <div className="cmt-status cmt-error" role="alert">
        {error}
      </div>
    );
  if (!failures.length) return null;
  return (
    <div className="cmt-failures">
      <div className="cmt-failures-head">
        <Icon name="statusWarning" />
        <span className="ellipsis">{failures.length === 1 ? tr('Commit check failed', '提交检查失败') : tr(`${failures.length} commit checks failed`, `${failures.length} 项提交检查失败`)}</span>
        <IconButton size="small" icon="refresh" text={tr('Rerun commit checks', '重新运行提交检查')} onClick={() => void commit({ checksOnly: true })} />
      </div>
      <div className="cmt-failures-list" role="alert">
        {failures.map((f) => (
          <Failure key={f.id} f={f} />
        ))}
      </div>
    </div>
  );
}

function Failure({ f }: { f: CheckFailure }) {
  const files = f.files ?? [];
  return (
    <div className="cmt-failure">
      <div className="selectable">{f.text}</div>
      {f.link && <ActionLink onClick={() => openExternal(f.link!.url)}>{f.link.text}</ActionLink>}
      {files.slice(0, 50).map((x) => (
        <div key={`${x.root}\u0000${x.path}\u0000${x.line ?? ''}`} className="cmt-failure-file">
          <ActionLink disabled={!hasService('openFile')} onClick={() => services.openFile({ ref: { kind: 'worktree', root: x.root, path: x.path }, line: x.line })}>
            {x.path}
            {x.line !== undefined && `:${x.line + 1}`}
          </ActionLink>
          {x.note && <span className="secondary ellipsis">{x.note}</span>}
        </div>
      ))}
      {files.length > 50 && <div className="secondary">{tr(`and ${files.length - 50} more`, `以及另外 ${files.length - 50} 个`)}</div>}
    </div>
  );
}

function AuthorLine() {
  const a = useAuthor();
  const row = useRef<HTMLDivElement>(null);
  const open = usePopups((s) => s.open === 'author');
  if (!a.author && a.date === null) return null;
  const name = a.author.replace(/\s*<.*$/, '');
  const text = [a.author && tr(`By ${name}`, `作者 ${name}`), a.date !== null && tr(`at ${dateText(a.date)}`, `日期 ${dateText(a.date)}`)].filter(Boolean).join(' ');
  return (
    <div className="cmt-author" ref={row}>
      <ActionLink onClick={() => usePopups.setState({ open: 'author' })}>
        <span {...tip(a.author)}>{text}</span>
      </ActionLink>
      <IconButton size="inline" icon="closeSmall" text={tr('Remove', '移除')} onClick={() => setAuthor({ author: '', date: null })} />
      {open && <AuthorPopup anchor={row} />}
    </div>
  );
}

function CommitButtons() {
  const phase = useFlow((s) => s.phase);
  const anyway = useFlow((s) => s.skipEarly);
  const amend = useAmend((s) => s.on);
  const loading = useAmend((s) => s.loading);
  const repos = useProject((s) => s.repos.length);
  const staging = useSettings((s) => s.git.stagingAreaEnabled);
  const [commitAll] = useUiState(COMMIT_ALL, true);
  const all = useStage((s) => staging && !!s.statuses && isCommitAll(s.statuses, commitAll));
  const options = usePopups((s) => s.open === 'options');
  const gear = useRef<HTMLSpanElement>(null);
  const disabled = !repos || phase !== 'idle' || loading;
  const text = anyway
    ? amend
      ? tr('Amend Anyway', '仍然修正')
      : tr('Commit Anyway', '仍然提交')
    : amend
      ? tr('Amend Commit', '修正提交')
      : all
        ? tr('Commit All', '全部提交')
        : tr('Commit', '提交');
  const push = amend ? tr('Amend Commit and Push…', '修正提交并推送…') : tr('Commit and Push…', '提交并推送…');
  return (
    <div className="cmt-buttons">
      <div className="cmt-buttons-main">
        <SplitButton
          variant="primary"
          disabled={disabled}
          tooltip={text}
          shortcut={shortcutText('commit.commit')}
          onClick={() => void commit()}
          menu={() => [{ action: 'commit.commitAndPush', text: push }, 'commit.commitAndRebase', 'commit.runChecks', '-', ...(staging ? [] : ['changes.createPatch', 'changes.shelve'])]}
        >
          {text}
        </SplitButton>
        <Button className="cmt-push" disabled={disabled} tooltip={push} shortcut={shortcutText('commit.commitAndPush')} onClick={() => void commit({ push: true })}>
          {push}
        </Button>
      </div>
      <span ref={gear}>
        <IconButton icon="settings" text={tr('Show Commit Options', '显示提交选项')} shortcut={shortcutText('commit.options')} active={options} onClick={() => usePopups.setState((s) => ({ open: s.open === 'options' ? null : 'options' }))} />
      </span>
      {options && <OptionsPopup anchor={gear} />}
    </div>
  );
}

export function CommitPanel() {
  const text = useMessage((s) => s.text);
  const ready = useMessage((s) => s.ready);
  const rules = useSettings((s) => s.commit);
  const [showMargin] = useUiState('commit.showMargin', true);
  const [wrap] = useUiState('commit.wrapOnTyping', false);
  const historyOpen = usePopups((s) => s.open === 'history');
  const hasHistory = useHistory((s) => s.messages.length > 0) && ready;
  const busy = useFlow((s) => s.phase === 'committing');
  const active = useTabActive();
  const editor = useRef<CommitMessageHandle>(null);
  const box = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState(false);
  // 隐藏窗口时关闭弹窗，否则锚点消失后会停在左上角。
  useEffect(() => {
    if (!active) usePopups.setState({ open: null });
  }, [active]);
  const limits = {
    blankLine: rules.checkBlankLine,
    subjectLimit: rules.checkSubjectLimit ? rules.subjectLimit : 0,
    bodyLimit: rules.checkBodyLimit ? rules.bodyLimit : 0,
  };
  return (
    <div className="cmt-panel">
      <div className="cmt-topline">
        <AmendControls />
        <IconButton icon="searchHistory" text={tr('Commit Message History', '提交消息历史')} shortcut={shortcutText('commit.history')} disabled={!hasHistory} onClick={() => usePopups.setState({ open: 'history' })} />
        <span className="cmt-gap" />
        {!stagingOn() && <IncludedLegend />}
      </div>
      <div
        ref={box}
        className={cx('cmt-message', focused && 'cmt-message-focused')}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) {
            e.preventDefault();
            focusMessage(0);
          }
        }}
      >
        <CommitMessageEditor
          ref={editor}
          value={text}
          onChange={typeMessage}
          readOnly={!ready || busy}
          margin={rules.subjectLimit || 72}
          showMargin={showMargin}
          wrapOnTyping={wrap}
          rules={limits}
          extensions={completion}
          onFocusChange={setFocused}
        />
      </div>
      {historyOpen && hasHistory && editor.current && <HistoryPopup anchor={box} editor={editor.current} />}
      <FlowStatus />
      <AuthorLine />
      <CommitButtons />
    </div>
  );
}
