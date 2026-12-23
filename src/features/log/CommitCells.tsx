/** 提交标题、作者、日期的单元格，供日志、文件历史、推送对话框等共用。 */
import { useSyncExternalStore } from 'react';
import type { LogCommit, LogRow } from '@/api/contract';
import { tr } from '@/i18n';
import { tip } from '@/ui';
import { findFixupTarget, fixupParts } from './fixup';
import { authorText, formatDate, formatTime, prettyDateTime, shortHash, userName } from './format';
import type { LogModel } from './model';

export { authorText, formatDate, formatTime, prettyDateTime, shortHash, userName } from './format';

type Authored = Pick<LogCommit, 'author' | 'committer'>;
type Dated = Pick<LogCommit, 'authorTime' | 'commitTime'>;

/** 作者短名；与提交者不同时带 `*`。 */
export function AuthorCell({ commit }: { commit: Authored }) {
  const text = authorText(commit);
  const who = (p: LogCommit['author']) => (p.email ? `${userName(p)} <${p.email}>` : userName(p));
  const full = text.endsWith('*') ? `${who(commit.author)}\n${tr('Committed by', '提交者')} ${who(commit.committer)}` : text;
  return (
    <span className="ellipsis log-author" {...tip(<span className="log-pre">{full}</span>, { onlyIfTruncated: !text.endsWith('*') })}>
      {text}
    </span>
  );
}

export const commitDateText = (c: Dated, commitTime = false) => prettyDateTime(commitTime ? c.commitTime : c.authorTime);

/** 当天与昨天显示相对日期。 */
export function DateCell({ commit, commitTime }: { commit: Dated; commitTime?: boolean }) {
  const t = commitTime ? commit.commitTime : commit.authorTime;
  return (
    <time className="ellipsis" dateTime={new Date(t).toISOString()} {...tip(`${formatDate(t)} ${formatTime(t)}`, { onlyIfTruncated: true })}>
      {prettyDateTime(t)}
    </time>
  );
}

/** 标题；给出 model 时把 fixup! 等前缀渲染为跳到目标提交的链接。 */
export function SubjectText({ commit, model }: { commit: LogCommit; model?: LogModel }) {
  const text = commit.subject || tr('(no message)', '（无消息）');
  if (model && /^(fixup|squash|amend)! /.test(text)) return <FixupSubject row={commit as LogRow} model={model} />;
  return <span className="ellipsis log-subject-text">{text}</span>;
}

function FixupSubject({ row, model }: { row: LogRow; model: LogModel }) {
  // 目标可能随滚动才读到，数据到达后重新查找。
  useSyncExternalStore(model.source.subscribe, model.source.version);
  const parts = fixupParts(row.subject);
  const [a, b] = model.table?.visibleRange() ?? [0, 0];
  return (
    <span className="ellipsis log-subject-text">
      {parts.map((p, i) => {
        const target = findFixupTarget(row, p.rest, (h) => model.source.cached(row.root, h), Math.max(50, b - a));
        if (!target) return <span key={i}>{p.prefix} </span>;
        return (
          <span key={i}>
            <a className="link" data-no-select {...tip(tr(`Go to commit ${shortHash(target.hash)}`, `跳转到提交 ${shortHash(target.hash)}`))} onClick={() => void model.jumpTo(target.hash, { root: target.root, commit: true })}>
              {p.prefix}
            </a>{' '}
          </span>
        );
      })}
      {parts[parts.length - 1]?.rest}
    </span>
  );
}
