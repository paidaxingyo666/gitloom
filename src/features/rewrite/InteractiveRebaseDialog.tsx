/** 交互式变基对话框 `Rebasing Commits`。 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { formatShortcut, registerActions, runAction, shortcutText } from '@/actions/registry';
import type { Action } from '@/actions/registry';
import type { Hash, LogCommit, RebaseEntry, Root } from '@/api/contract';
import { tr } from '@/i18n';
import type { DialogProps } from '@/state/dialogs';
import { openDialog } from '@/state/dialogs';
import { ActionLink, Button, confirm, Dialog, openMenuAt, refreshActions, SplitButton, Splitter, Toolbar, useActionViews } from '@/ui';
import { emptySelection, fromRows, selectedRows, selectRow } from '@/ui/list';
import type { RowSelection } from '@/ui/list';
import { CommitSidePanel } from './CommitSidePanel';
import type { CommitSideHandle } from './CommitSidePanel';
import { GitCommandsDialog } from './GitCommandsDialog';
import { prettySquash } from './squashMessage';
import { TodoTable } from './TodoTable';
import type { TodoTableHandle } from './TodoTable';
import * as m from './todoModel';

export type PlanCommit = LogCommit & { message: string };

const CONTEXT = 'rewriteTodo';
const IDS = { up: 'rewrite.todo.up', down: 'rewrite.todo.down', pick: 'rewrite.todo.pick', edit: 'rewrite.todo.edit', reword: 'rewrite.todo.reword', squash: 'rewrite.todo.squash', fixup: 'rewrite.todo.fixup', drop: 'rewrite.todo.drop' };
const both = (k: string) => ({ mac: k, win: k });

interface TodoState {
  todo: m.Todo;
  rows: number[];
  editing: Hash | null;
  history: m.TodoHistory;
  side: RefObject<CommitSideHandle | null>;
  move: (dir: 1 | -1) => void;
  doUnite: (squash: boolean) => void;
  apply: (t: m.Todo) => void;
  beginEdit: (t: m.Todo, row: number) => void;
  travel: (h: m.TodoHistory) => void;
}

/** get 返回 null 表示对话框没有打开；此时动作仍登记着，供键位设置页列出。 */
export function todoActions(get: () => TodoState | null, after = () => {}): Action[] {
  const act = (id: string, en: string, zh: string, icon: string | undefined, shortcut: Action['shortcut'], enabled: (s: TodoState) => boolean, run: (s: TodoState) => void): Action => ({
    id,
    text: () => tr(en, zh),
    icon,
    shortcut,
    context: CONTEXT,
    hidden: true,
    isEnabled: () => {
      const s = get();
      return !!s && !s.editing && s.rows.length > 0 && enabled(s);
    },
    run: () => {
      const s = get();
      if (!s) return;
      run(s);
      after();
    },
  });
  return [
    act(IDS.up, 'Move Up', '上移', 'moveUp', both('Alt+Up'), (s) => !!m.moveRows(s.todo, s.rows, -1), (s) => s.move(-1)),
    act(IDS.down, 'Move Down', '下移', 'moveDown', both('Alt+Down'), (s) => !!m.moveRows(s.todo, s.rows, 1), (s) => s.move(1)),
    act(IDS.pick, 'Pick', '选取', 'rollback', both('Alt+P'), (s) => m.canPick(s.todo, s.rows), (s) => s.apply(m.pick(s.todo, s.rows))),
    act(IDS.edit, 'Stop to Edit', '停下编辑', 'pause', both('Alt+E'), (s) => m.canEdit(s.todo, s.rows), (s) => s.apply(m.edit(s.todo, s.rows))),
    act(IDS.reword, 'Reword', '改写消息', undefined, { mac: ['Alt+R', 'F2', 'Shift+F6'], win: ['Alt+R', 'F2', 'Shift+F6'] }, (s) => m.canReword(s.todo, s.rows), (s) => s.beginEdit(s.todo, s.rows[0])),
    act(IDS.squash, 'Squash', '压缩', undefined, both('Alt+S'), (s) => m.canUnite(s.todo, s.rows), (s) => s.doUnite(true)),
    act(IDS.fixup, 'Fixup', '修正', undefined, both('Alt+F'), (s) => m.canUnite(s.todo, s.rows), (s) => s.doUnite(false)),
    act(IDS.drop, 'Drop', '丢弃', undefined, { mac: ['Alt+D', 'Delete', 'Backspace'], win: ['Alt+D', 'Delete'] }, (s) => m.canDrop(s.todo, s.rows), (s) => s.apply(m.drop(s.todo, s.rows))),
    act('rewrite.todo.undo', 'Undo', '撤销', undefined, { mac: 'Mod+Z', win: ['Ctrl+Z', 'Alt+Backspace'] }, (s) => s.history.index > 0, (s) => s.travel(m.undo(s.history))),
    act('rewrite.todo.redo', 'Redo', '重做', undefined, { mac: ['Mod+Shift+Z', 'Alt+Shift+Backspace'], win: ['Ctrl+Shift+Z', 'Alt+Shift+Backspace'] }, (s) => s.history.index < s.history.states.length - 1, (s) => s.travel(m.redo(s.history))),
    act('rewrite.todo.diff', 'Show Diff', '显示差异', 'diff', both('Mod+D'), () => true, (s) => s.side.current?.openDiff()),
  ];
}

export function InteractiveRebaseDialog({ root, commits, entries, close }: { root: Root; commits: PlanCommit[]; /** 初始条目；缺省全部为 pick。 */ entries?: RebaseEntry[] } & DialogProps<RebaseEntry[]>) {
  const byHash = useMemo(() => new Map(commits.map((c) => [c.hash, c])), [commits]);
  const original = (h: Hash) => byHash.get(h)?.message ?? '';
  const [initial] = useState(() => m.fromEntries(entries ?? commits.map((c) => ({ action: 'pick', hash: c.hash })), original));
  const [history, setHistory] = useState(() => m.startHistory(initial));
  const [selection, setSelection] = useState<RowSelection>(() => (initial.length ? selectRow(0) : emptySelection));
  const [editing, setEditing] = useState<Hash | null>(null);
  const table = useRef<TodoTableHandle>(null);
  const side = useRef<CommitSideHandle>(null);
  const todo = m.current(history);
  const modified = !m.sameTodo(todo, initial);
  const rows = useMemo(() => selectedRows(selection), [selection]);
  const hashes = useMemo(() => rows.map((i) => todo[i]?.hash).filter(Boolean), [rows, todo]);

  /** 行的位置变化后按提交恢复选择。 */
  const reselect = (t: m.Todo, keep: readonly Hash[], lead?: Hash) => {
    const set = new Set(keep);
    const next = t.flatMap((r, i) => (set.has(r.hash) ? [i] : []));
    const l = lead ? t.findIndex((r) => r.hash === lead) : -1;
    setSelection(fromRows(next, l >= 0 ? l : next[0]));
    requestAnimationFrame(() => table.current?.reveal(l >= 0 ? l : (next[0] ?? 0)));
  };
  const apply = (t: m.Todo) => {
    setHistory(m.push(history, t));
    reselect(t, hashes, todo[selection.lead]?.hash);
  };
  const travel = (h: m.TodoHistory) => {
    setHistory(h);
    reselect(m.current(h), hashes, todo[selection.lead]?.hash);
  };
  const beginEdit = (t: m.Todo, row: number) => {
    setSelection(selectRow(row));
    setEditing(t[row].hash);
  };
  const doUnite = (squash: boolean) => {
    const wasGroup = new Set(todo.filter((r) => r.root).map((r) => r.root));
    const u = m.unite(todo, rows);
    const top = todo.find((r) => r.hash === u.todo[u.root].hash)!;
    let next = u.todo;
    if (squash) {
      // 已是组时根的消息包含旧子项，只需并入新加的提交。
      const head = wasGroup.has(top.hash) ? m.messageOf(top, original) : m.messageOf({ ...top, message: top.action === 'reword' ? top.message : undefined }, original);
      next = m.reword(next, u.root, prettySquash([head, ...u.added.map(original)]), original(top.hash));
    }
    setHistory(m.push(history, next));
    if (squash) beginEdit(next, u.root);
    else reselect(next, hashes, todo[selection.lead]?.hash);
  };
  const move = (dir: 1 | -1) => {
    const t = m.moveRows(todo, rows, dir);
    if (t) apply(t);
  };

  const state: TodoState = { todo, rows, editing, move, doUnite, apply, beginEdit, travel, history, side };
  const latest = useRef(state);
  latest.current = state;
  useEffect(() => {
    // 点击工具栏按钮后把焦点还给表格；进入消息编辑时由编辑器自己取得焦点。
    return registerActions(...todoActions(() => latest.current, () => requestAnimationFrame(() => !latest.current.editing && table.current?.focus())));
  }, []);
  useEffect(refreshActions, [todo, rows, editing, history]);

  const cancel = async () => {
    if (editing || modified) {
      const ok = await confirm({
        title: tr('Cancel Rebase', '取消变基'),
        message: tr('Discard changes and cancel rebase?', '放弃更改并取消变基？'),
        okText: tr('Discard', '放弃'),
        cancelText: tr('Continue Rebasing', '继续变基'),
      });
      if (!ok) return;
    }
    close();
  };
  const finishEdit = (message?: string) => {
    const row = todo.findIndex((r) => r.hash === editing);
    if (message !== undefined) setHistory(m.push(history, m.reword(todo, row, message, original(editing!))));
    setEditing(null);
    requestAnimationFrame(() => table.current?.focus());
  };
  const cancelEdit = async (dirty: boolean) => {
    if (dirty) {
      const ok = await confirm({
        title: tr('Cancel Reword', '取消改写'),
        message: tr('Entered commit message will be lost', '输入的提交消息将丢失'),
        okText: tr('Cancel Reword', '取消改写'),
        cancelText: tr('Keep Editing', '继续编辑'),
      });
      if (!ok) return;
    }
    finishEdit();
  };
  const showCommands = () => void openDialog(GitCommandsDialog, { entries: m.toEntries(todo), subjectOf: (h: Hash) => byHash.get(h)?.subject ?? '' });
  const menu = () => [IDS.pick, IDS.edit, IDS.reword, IDS.squash, IDS.fixup, IDS.drop, '-', { text: tr('View Git Commands', '查看 Git 命令'), disabled: !!editing, run: showCommands }];

  return (
    <Dialog
      title={tr('Rebasing Commits', '正在变基提交')}
      okText={tr('Start Rebasing', '开始变基')}
      onOk={() => close(m.toEntries(todo))}
      okDisabled={!!editing}
      onCancel={() => void cancel()}
      width={1000}
      height={550}
      minWidth={560}
      minHeight={300}
      sizeKey="rewrite.interactive"
      noPadding
      className="rewrite-interactive"
    >
      <Splitter
        direction="horizontal"
        defaultSize={0.5}
        storageKey="rewrite.interactiveSplit"
        minFirst={260}
        minSecond={200}
        first={
          <div className="rewrite-todo-pane" data-context={CONTEXT}>
            <div className="rewrite-todo-bar">
              <Toolbar items={[IDS.up, IDS.down, IDS.pick, IDS.edit]} noOverflow label={tr('Rebase actions', '变基操作')} />
              <span className="rewrite-bar-sep" />
              <TextActions />
              <span className="rewrite-bar-gap" />
              {modified && (
                <ActionLink
                  onClick={() => {
                    setEditing(null);
                    setHistory(m.push(history, initial));
                    reselect(initial, hashes);
                    table.current?.focus();
                  }}
                >
                  {tr('Reset', '重置')}
                </ActionLink>
              )}
            </div>
            <TodoTable
              ref={table}
              todo={todo}
              original={original}
              selection={selection}
              onSelection={setSelection}
              editing={editing}
              onEdit={(row) => m.canReword(todo, [row]) && beginEdit(todo, row)}
              onEditDone={finishEdit}
              onEditCancel={(dirty) => void cancelEdit(dirty)}
              onDrop={(moved, gap) => {
                const t = m.dropRows(todo, moved, gap);
                setHistory(m.push(history, t));
                reselect(t, moved.map((i) => todo[i].hash), todo[selection.lead]?.hash);
              }}
              onMenu={(x, y) => openMenuAt({ left: x, top: y, right: x, bottom: y }, menu(), { gap: 0 })}
            />
          </div>
        }
        second={<CommitSidePanel ref={side} root={root} hashes={hashes} order={commits} />}
      />
    </Dialog>
  );
}

function TextActions() {
  const [reword, squash, drop] = useActionViews([IDS.reword, IDS.squash, IDS.drop]);
  const run = (id: string) => () => void runAction(id);
  return (
    <>
      <Button disabled={!reword?.enabled} shortcut={shortcutText(IDS.reword)} tooltip={reword?.text} onClick={run(IDS.reword)}>
        {tr('Reword', '改写消息')}
      </Button>
      <SplitButton
        disabled={!squash?.enabled}
        tooltip={squash?.text}
        shortcut={formatShortcut('Alt+S')}
        onClick={run(IDS.squash)}
        menu={[IDS.fixup]}
      >
        {tr('Squash', '压缩')}
      </SplitButton>
      <Button disabled={!drop?.enabled} shortcut={shortcutText(IDS.drop)} tooltip={drop?.text} onClick={run(IDS.drop)}>
        {tr('Drop', '丢弃')}
      </Button>
    </>
  );
}
