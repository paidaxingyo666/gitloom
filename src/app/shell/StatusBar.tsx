import { useEffect, useRef, useState } from 'react';
import { tr } from '@/i18n';
import { activateToolWindow, useLayout } from '@/state/layout';
import { useNotifications } from '@/state/notifications';
import { useActiveRepo, useProject } from '@/state/project';
import { cancelTask, useTasks } from '@/state/tasks';
import type { Task } from '@/state/tasks';
import { ActionLink, Icon, IconButton, Popup, ProgressBar, tip } from '@/ui';
import { operationText } from '../repoOps';
import { useEditorStatusStore } from '../toolWindowContext';

/** 通知在状态栏停留的时间。 */
const MESSAGE_MS = 60_000;

export function StatusBar() {
  return (
    <footer className="statusbar" role="contentinfo">
      <Message />
      <span className="statusbar-space" />
      <Progress />
      <EditorInfo />
      <RepoState />
    </footer>
  );
}

/** 左侧：当前文件路径；没有打开文件时是最近一条通知。 */
function Message() {
  const active = useLayout((s) => s.activeEditor);
  const path = useEditorStatusStore((s) => (active ? s.status[active]?.path : undefined));
  const last = useNotifications((s) => s.items[s.items.length - 1]);
  const [expired, setExpired] = useState(0);
  useEffect(() => {
    if (!last) return;
    const t = setTimeout(() => setExpired(last.id), Math.max(0, last.time + MESSAGE_MS - Date.now()));
    return () => clearTimeout(t);
  }, [last]);
  if (path) {
    const parts = path.split('/');
    return (
      <div className="statusbar-path ellipsis" title={path}>
        {parts.map((p, i) => (
          <span key={i}>{i > 0 && <Icon name="chevronRight" size={12} />}{p}</span>
        ))}
      </div>
    );
  }
  if (!last || expired === last.id) return <span />;
  const text = [last.title, last.content?.split('\n')[0]].filter(Boolean).join(': ');
  return (
    <button type="button" className="statusbar-item ellipsis" onClick={() => activateToolWindow('notifications')} title={text}>
      {text}
    </button>
  );
}

function EditorInfo() {
  const active = useLayout((s) => s.activeEditor);
  const st = useEditorStatusStore((s) => (active ? s.status[active] : undefined));
  if (!st) return null;
  return (
    <>
      {st.line !== undefined && <span className="statusbar-item" {...tip(tr('Line:Column', '行:列'))}>{st.line}:{st.column ?? 1}</span>}
      {st.eol && <span className="statusbar-item" {...tip(tr('Line separator', '换行符'))}>{st.eol}</span>}
      {st.encoding && <span className="statusbar-item" {...tip(tr('File encoding', '文件编码'))}>{st.encoding}</span>}
      {st.readOnly && <span className="statusbar-item" {...tip(tr('Read-only', '只读'))}><Icon name="lock" /></span>}
    </>
  );
}

function RepoState() {
  const repo = useActiveRepo();
  const many = useProject((s) => s.repos.length > 1);
  if (!repo) return null;
  const special = operationText(repo);
  const conflicts = repo.conflictCount;
  if (!special && !conflicts) return null;
  return (
    <span className="statusbar-item">
      <Icon name="statusWarning" size={14} />
      {many && `${repo.name}: `}
      {special}
      {conflicts > 0 && `${special ? ' · ' : ''}${tr(`${conflicts} ${conflicts === 1 ? 'conflict' : 'conflicts'}`, `${conflicts} 个冲突`)}`}
    </span>
  );
}

const taskText = (t: Task) => (t.canceling ? tr(`Stopping - ${t.title}`, `正在停止 - ${t.title}`) : t.title);

function Progress() {
  const tasks = useTasks((s) => s.tasks);
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const t = tasks[tasks.length - 1];
  if (!t && !open) return null;
  return (
    <div className="statusbar-progress" ref={anchor}>
      {t && (
        <>
          <button type="button" className="statusbar-item ellipsis" onClick={() => setOpen(!open)} aria-haspopup="dialog" aria-expanded={open} title={t.text || t.title}>{taskText(t)}</button>
          <ProgressBar value={t.fraction} width={104} label={t.title} />
          {t.cancellable && <IconButton size="inline" icon="stop" text={tr('Cancel', '取消')} disabled={t.canceling} onClick={() => cancelTask(t.id)} />}
        </>
      )}
      {tasks.length > 1 && <ActionLink onClick={() => setOpen(!open)}>{open ? tr(`Hide processes (${tasks.length})`, `隐藏进程（${tasks.length}）`) : tr(`Show all (${tasks.length})`, `显示全部（${tasks.length}）`)}</ActionLink>}
      {open && (
        <Popup anchor={anchor} placement="top-end" onClose={() => setOpen(false)} aria-label={tr('Processes', '后台进程')} className="processes" minWidth={380}>
          <div className="processes-title">{tr('Processes', '后台进程')}</div>
          {!tasks.length && <div className="processes-empty">{tr('All background tasks completed', '所有后台任务已完成')}</div>}
          {tasks.map((x) => (
            <div key={x.id} className="process">
              <div className="process-main">
                <div className="ellipsis" title={x.title}>{taskText(x)}</div>
                <ProgressBar value={x.fraction} width="100%" label={x.title} />
                <div className="process-text ellipsis">{x.text || '\u00a0'}</div>
              </div>
              {x.cancellable && <IconButton size="inline" icon="stop" text={tr('Cancel', '取消')} disabled={x.canceling} onClick={() => cancelTask(x.id)} />}
            </div>
          ))}
        </Popup>
      )}
    </div>
  );
}
