/** 传入、传出提交的计数与图标。 */
import type { RepoInfo, Root } from '@/api/contract';
import { isUnfetched, useIncoming } from '@/features/sync/incoming';
import { plural, tr } from '@/i18n';
import { Icon } from '@/ui';
import './branches.css';
import { localBranch, reposOf } from './refs';

export interface InOut {
  /** 0 表示有传入但数量未知（尚未获取）；undefined 表示没有。 */
  incoming?: number;
  outgoing?: number;
  /** 有传入提交的仓库数。 */
  incomingRepos: number;
  outgoingRepos: number;
}

type IncomingState = ReturnType<typeof useIncoming.getState>;

export function inOutOf(state: IncomingState, repos: readonly RepoInfo[], name: string): InOut {
  const r: InOut = { incomingRepos: 0, outgoingRepos: 0 };
  for (const repo of repos) {
    const b = localBranch(repo, name);
    const t = b?.tracking;
    if (!b || !t || t.gone) continue;
    if (t.behind > 0 || isUnfetched(state, repo, b)) {
      r.incoming = (r.incoming ?? 0) + t.behind;
      r.incomingRepos++;
    }
    if (t.ahead > 0) {
      r.outgoing = (r.outgoing ?? 0) + t.ahead;
      r.outgoingRepos++;
    }
  }
  return r;
}

export function useInOut(roots: Root[], name: string | null): InOut {
  const state = useIncoming();
  return name ? inOutOf(state, reposOf(roots), name) : { incomingRepos: 0, outgoingRepos: 0 };
}

export function inOutText(s: InOut, multi: boolean): string[] {
  const line = (n: number, repos: number, en: string, zh: string) =>
    multi && repos > 1
      ? tr(`${n} ${en} ${plural(n, 'commit', 'commits')} in ${repos} repositories`, `${repos} 个仓库中有 ${n} 个${zh}提交`)
      : tr(`${n} ${en} ${plural(n, 'commit', 'commits')}`, `${n} 个${zh}提交`);
  const out: string[] = [];
  if (s.incoming === 0) out.push(tr('Some incoming commits are not fetched', '部分传入提交尚未获取'));
  else if (s.incoming) out.push(line(s.incoming, s.incomingRepos, 'incoming', '传入'));
  if (s.outgoing) out.push(line(s.outgoing, s.outgoingRepos, 'outgoing', '传出'));
  return out;
}

const count = (n: number) => (n > 99 ? '99+' : String(n));

/** 行内的 “↓n ↑m”；未获取时只有图标。 */
export function InOutBadge({ value }: { value: InOut }) {
  if (value.incoming === undefined && value.outgoing === undefined) return null;
  return (
    <span className="br-io" aria-label={inOutText(value, true).join(', ')}>
      {value.incoming !== undefined && <><Icon name="changesUpdate_12" size={12} />{value.incoming > 0 && <span className="br-in">{count(value.incoming)}</span>}</>}
      {value.outgoing !== undefined && <><Icon name="changesPush_12" size={12} /><span className="br-out">{count(value.outgoing)}</span></>}
    </span>
  );
}
