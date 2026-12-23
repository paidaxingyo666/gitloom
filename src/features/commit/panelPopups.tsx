/** 提交面板的弹窗：消息历史、提交选项、作者编辑。 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { rpc } from '@/api/client';
import { tr } from '@/i18n';
import { notifyError } from '@/state/notifications';
import { useProject } from '@/state/project';
import { patchSettings, useSettings } from '@/state/settings';
import { Checkbox, ComboBox, GroupHeader, Popup, TextField, isIme } from '@/ui';
import type { CommitMessageHandle } from '@/ui/editor';
import { Highlight, VirtualList, emptySelection, firstSelected, selectRow, type RowSelection } from '@/ui/list';
import { useAmend } from './amend';
import { includedItems, useInclusion } from './inclusion';
import { oneLine, stagingOn } from './common';
import { useCommitInfo, useHistory } from './message';
import { authorText, dateInput, getAuthor, isValidAuthor, parseDateInput, setAuthor, useAuthor, useOptions } from './options';
import { closePopup } from './popups';
import { useStage } from './stage/store';

const failed = (e: unknown) => notifyError(tr('Failed to save settings', '保存设置失败'), e);

/** 历史列表：高亮即预览并全选，确认后作为一步可撤销的修改，取消则恢复原文。 */
export function HistoryPopup({ anchor, editor }: { anchor: RefObject<HTMLElement | null>; editor: CommitMessageHandle }) {
  const messages = useHistory((s) => s.messages);
  const [sel, setSel] = useState<RowSelection>(emptySelection);
  const original = useRef(editor.getText());
  const accepted = useRef(false);
  const rows = Math.min(7, Math.max(1, messages.length));

  const preview = (i: number) => {
    if (messages[i] !== undefined) editor.setText(messages[i], { selectAll: true, addToHistory: false });
  };
  // 打开时即选中最新一条并预览。
  useEffect(() => {
    if (!messages.length) return;
    setSel(selectRow(0));
    preview(0);
    return () => {
      if (!accepted.current) editor.setText(original.current, { addToHistory: false });
    };
  }, []);
  const accept = (i: number) => {
    accepted.current = true;
    editor.setText(original.current, { addToHistory: false });
    editor.setText(messages[i], { selectAll: true });
    closePopup();
    editor.focus();
  };
  return (
    <Popup anchor={anchor} placement="top-start" gap={4} matchWidth minWidth={320} className="cmt-history" onClose={closePopup} aria-label={tr('Commit Message History', '提交消息历史')}>
      <div className="cmt-history-title">{tr('Commit Message History', '提交消息历史')}</div>
      <div style={{ height: `calc(${rows} * var(--row-height) + 8px)` }}>
        <VirtualList
          source={messages}
          multi={false}
          autoFocus
          ariaLabel={tr('Commit Message History', '提交消息历史')}
          selection={sel}
          onSelectionChange={(s) => {
            setSel(s);
            const i = firstSelected(s);
            if (i !== undefined && i !== null) preview(i);
          }}
          speedSearchText={(i) => oneLine(messages[i], 200)}
          onRowClick={(i) => accept(i)}
          onActivate={(i) => accept(i)}
          renderRow={(m, _i, s) => {
            const text = oneLine(m ?? '', 200);
            return (
              <div className="vl-content ellipsis">
                <Highlight text={text} ranges={s.matcher?.match(text)} />
              </div>
            );
          }}
        />
      </div>
    </Popup>
  );
}

/** 作者候选：历史作者在前，其后为日志中出现过的用户。 */
function useAuthors(): string[] {
  const known = useCommitInfo((s) => s.info?.knownAuthors);
  const project = useProject((s) => s.project?.id);
  const [users, setUsers] = useState<string[]>([]);
  useEffect(() => {
    if (!project) return;
    let live = true;
    rpc('log.users', { project }).then(
      (list) => live && setUsers(list.map(authorText)),
      // 候选只是辅助，仍可手动输入。
      () => {},
    );
    return () => {
      live = false;
    };
  }, [project]);
  return useMemo(() => [...new Set([...(known ?? []).map(authorText), ...users])], [known, users]);
}

function AuthorField({ autoFocus, onDone }: { autoFocus?: boolean; onDone?: () => void }) {
  const current = useAuthor();
  const authors = useAuthors();
  const [text, setText] = useState(current.author);
  const latest = useRef(text);
  latest.current = text;
  const me = useCommitInfo((s) => s.info?.roots.find((r) => r.identity)?.identity);
  const apply = () => {
    const v = latest.current.trim();
    if (!v || isValidAuthor(v)) setAuthor({ ...getAuthor(), author: v });
  };
  const applyRef = useRef(apply);
  applyRef.current = apply;
  // 弹窗关闭时保存。
  useEffect(() => () => applyRef.current(), []);
  const bad = !!text.trim() && !isValidAuthor(text);
  const other = !bad && !!text.trim() && !!me && text.trim() !== authorText(me);
  return (
    <ComboBox
      value={text}
      onChange={setText}
      options={authors}
      placeholder={me ? authorText(me) : 'Name <mail@example.com>'}
      autoFocus={autoFocus}
      error={bad ? tr('Author should be in the format: Name <email>', '作者格式应为：姓名 <邮箱>') : undefined}
      warning={other ? tr('Author differs from default', '作者与默认值不同') : undefined}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' || isIme(e) || e.defaultPrevented || bad || !onDone) return;
        e.preventDefault();
        onDone();
      }}
      aria-label={tr('Author', '作者')}
    />
  );
}

/** 作者日期；留空为提交时刻。 */
function DateField({ onDone }: { onDone?: () => void }) {
  const current = useAuthor();
  const [text, setText] = useState(dateInput(current.date));
  const latest = useRef(text);
  latest.current = text;
  // 弹窗关闭时保存；没有改动就不动，免得丢掉毫秒以下的精度。
  useEffect(
    () => () => {
      const a = getAuthor();
      const date = parseDateInput(latest.current);
      if (date !== undefined && latest.current.trim() !== dateInput(a.date)) setAuthor({ ...a, date });
    },
    [],
  );
  const bad = parseDateInput(text) === undefined;
  return (
    <TextField
      value={text}
      onChange={setText}
      placeholder={tr('Time of the commit', '提交时刻')}
      error={bad ? tr('Date should be in the format: YYYY-MM-DD HH:MM', '日期格式应为：YYYY-MM-DD HH:MM') : undefined}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' || isIme(e) || bad || !onDone) return;
        e.preventDefault();
        onDone();
      }}
      aria-label={tr('Author date', '作者日期')}
    />
  );
}

export function AuthorPopup({ anchor }: { anchor: RefObject<HTMLElement | null> }) {
  return (
    <Popup anchor={anchor} placement="top-start" gap={4} className="cmt-author-popup" onClose={closePopup} aria-label={tr('Author', '作者')}>
      <label className="cmt-option-row">
        <span>{tr('Author:', '作者：')}</span>
        <AuthorField autoFocus onDone={closePopup} />
      </label>
      <label className="cmt-option-row">
        <span>{tr('Date:', '日期：')}</span>
        <DateField onDone={closePopup} />
      </label>
    </Popup>
  );
}

/** 参与提交的仓库；一个都没选时视为全部。 */
function useHasHooks(): boolean {
  const info = useCommitInfo((s) => s.info);
  useInclusion((s) => s.included);
  const statuses = useStage((s) => s.statuses);
  const picked = new Set(stagingOn() ? statuses?.filter((s) => s.staged.length).map((s) => s.root) : includedItems().map((i) => i.root));
  return !!info?.roots.some((r) => r.hasHooks && (!picked.size || picked.has(r.root)));
}

export function OptionsPopup({ anchor }: { anchor: RefObject<HTMLElement | null> }) {
  const commit = useSettings((s) => s.commit);
  const hooksEnabled = useSettings((s) => s.git.runHooks);
  const runHooks = useOptions((s) => s.runHooks);
  const amendSpecific = useAmend((s) => !!s.target);
  const hasHooks = useHasHooks();
  const me = useCommitInfo((s) => s.info?.roots.find((r) => r.identity)?.identity);
  const patch = (p: Partial<typeof commit>) => void patchSettings({ commit: p }).catch(failed);
  return (
    <Popup anchor={anchor} placement="top-end" gap={4} className="cmt-options" onClose={closePopup} aria-label={tr('Commit Options', '提交选项')}>
      <GroupHeader>Git</GroupHeader>
      <label className="cmt-option-row">
        <span>{tr('Author:', '作者：')}</span>
        {amendSpecific ? <span className="secondary">{tr('Kept from the amended commit', '沿用被修正的提交')}</span> : <AuthorField onDone={closePopup} />}
      </label>
      {!amendSpecific && (
        <label className="cmt-option-row">
          <span>{tr('Date:', '日期：')}</span>
          <DateField onDone={closePopup} />
        </label>
      )}
      <Checkbox
        checked={commit.signOff}
        onChange={(signOff) => patch({ signOff })}
        tooltip={tr(`Adds the following line at the end of the commit message:\nSigned-off by: ${me ? authorText(me) : ''}`, `在提交消息末尾添加以下行：\nSigned-off by: ${me ? authorText(me) : ''}`)}
      >
        {tr('Sign-off commit', '签署提交')}
      </Checkbox>
      <GroupHeader>{tr('Commit Checks', '提交检查')}</GroupHeader>
      {hasHooks && (
        <Checkbox
          checked={hooksEnabled && runHooks}
          disabled={!hooksEnabled}
          onChange={(v) => useOptions.setState({ runHooks: v })}
          tooltip={
            hooksEnabled
              ? tr("If unchecked, Git hooks will be skipped with the '--no-verify' option for the upcoming commit", '取消勾选后，下一次提交将使用 “--no-verify” 跳过 Git 钩子')
              : tr('Running Git hooks is disabled in Advanced Settings', '已在高级设置中禁用运行 Git 钩子')
          }
        >
          {tr('Run Git hooks', '运行 Git 钩子')}
        </Checkbox>
      )}
      <Checkbox checked={commit.checkConflictMarkers} onChange={(checkConflictMarkers) => patch({ checkConflictMarkers })}>
        {tr('Check for conflict markers', '检查冲突标记')}
      </Checkbox>
      <Checkbox checked={commit.checkTodo} onChange={(checkTodo) => patch({ checkTodo })}>
        {tr('Check TODO', '检查 TODO')}
      </Checkbox>
    </Popup>
  );
}
