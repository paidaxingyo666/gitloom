/** 提交详情：信息、作者、签名、引用与包含分支；多选时依次堆叠。 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { rpc, toRpcError } from '@/api/client';
import type { CommitDetails, Hash, RefKind, RefLabel, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { services } from '@/services';
import { useProject } from '@/state/project';
import { useSettings } from '@/state/settings';
import { ActionLink, cx, EmptyState, Icon, Link, openContextMenu, Spinner, tip } from '@/ui';
import { rootColors } from '@/ui/changes';
import { formatDate, formatTime, samePerson, shortHash, signatureView, userName } from './format';
import { CommitMessage } from './message';
import type { CommitId } from './model';
import { RefIcon, textWidth } from './RefLabels';
import { SignatureTip } from './SignatureTip';
import { commitKey } from './source';
import './log.css';

const MAX_COMMITS = 50;
const MAX_REFS = 100;
const DEBOUNCE = 60;

export function CommitDetailsPanel({ root, hashes }: { root: Root; hashes: Hash[] }) {
  const key = hashes.join(' ');
  // 调用方常在渲染时新建数组，按内容比较。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const commits = useMemo(() => hashes.map((hash) => ({ root, hash })), [root, key]);
  return <CommitDetailsList commits={commits} total={commits.length} />;
}

interface ListProps {
  commits: readonly CommitId[];
  total: number;
  onNavigate?: (root: Root, hash: Hash) => void;
}

const inMainLog = (root: Root, hash: Hash) => services.showInLog(root, hash);

export function CommitDetailsList({ commits, total, onNavigate = inMainLog }: ListProps) {
  const shown = commits.slice(0, MAX_COMMITS);
  const key = shown.map((c) => commitKey(c.root, c.hash)).join('\u0001');
  const [state, setState] = useState<{ key: string; list: CommitDetails[]; error?: string }>({ key: '', list: [] });
  const [retry, setRetry] = useState(0);
  // 引用会随仓库变化，提交内容不会，刷新时保留旧内容直到新结果到达。
  const refsKey = useRefsKey(shown);

  useEffect(() => {
    if (!key) return setState({ key, list: [] });
    let alive = true;
    const t = setTimeout(() => {
      rpc('log.details', { commits: shown.map(({ root, hash }) => ({ root, hash })), withSignature: false }).then(
        (list) => {
          if (!alive) return;
          setState({ key, list });
          // 签名校验要启动 gpg，晚到也不应拖慢其余内容。
          rpc('log.details', { commits: shown.map(({ root, hash }) => ({ root, hash })), withSignature: true }).then((signed) => alive && setState({ key, list: signed }), () => {});
        },
        (e) => alive && setState({ key, list: [], error: toRpcError(e).message }),
      );
    }, DEBOUNCE);
    return () => {
      alive = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, refsKey, retry]);

  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (box.current) box.current.scrollTop = 0;
  }, [state.key]);

  if (!key) return <div className="log-details"><EmptyState lines={[tr('No commits selected', '未选择提交')]} /></div>;
  if (state.error && state.key === key)
    return <div className="log-details"><EmptyState lines={[tr('Error loading commit details', '加载提交详情出错'), state.error, { link: tr('Refresh', '刷新'), onClick: () => setRetry(retry + 1) }]} /></div>;
  return (
    <div ref={box} className={cx('log-details selectable', state.key !== key && 'log-details-stale')} tabIndex={-1} aria-label={tr('Commit details', '提交详情')} onContextMenu={copyMenu}>
      {state.list.map((d) => <Details key={commitKey(d.root, d.hash)} d={d} onNavigate={onNavigate} />)}
      {total > MAX_COMMITS && <div className="log-details-more secondary">{tr(`(showing ${MAX_COMMITS} of ${total} selected commits)`, `（显示所选 ${total} 个提交中的 ${MAX_COMMITS} 个）`)}</div>}
    </div>
  );
}

function copyMenu(e: React.MouseEvent) {
  const text = window.getSelection()?.toString() ?? '';
  openContextMenu(e, [{ text: tr('Copy', '复制'), icon: 'copy', disabled: !text, run: () => services.copyToClipboard(text) }]);
}

/** 所涉仓库的引用指纹。 */
function useRefsKey(commits: readonly CommitId[]): string {
  const roots = new Set(commits.map((c) => c.root));
  return useProject((s) => s.repos.filter((r) => roots.has(r.root)).map((r) => `${r.head}${[...r.localBranches, ...r.remoteBranches, ...r.tags].map((b) => b.name + b.hash).join()}`).join());
}

function Details({ d, onNavigate }: { d: CommitDetails; onNavigate: (root: Root, hash: Hash) => void }) {
  const repos = useProject((s) => s.repos);
  const repo = repos.find((r) => r.root === d.root);
  const color = useMemo(() => rootColors(repos).get(d.root), [repos, d.root]);
  const other = !samePerson(d.author, d.committer);
  const otherTime = Math.abs(d.commitTime - d.authorTime) >= 1000;
  const when = (t: number) => tr(`on ${formatDate(t)} at ${formatTime(t)}`, `${formatDate(t)} ${formatTime(t)}`);
  const signature = d.signature && d.signature.status !== 'none' ? { ...d.signature, ...signatureView(d.signature) } : null;
  return (
    <section className="log-details-commit" aria-label={shortHash(d.hash)}>
      <CommitMessage root={d.root} message={d.message} onNavigate={onNavigate} />
      <div className="log-details-meta">
        {repos.length > 1 && (
          <div className="log-details-root">
            <span className="log-root-chip" style={{ background: color }} />
            {repo?.name ?? d.root}
          </div>
        )}
        <div>
          <a className="link" role="link" tabIndex={0} data-hash={d.hash} {...tip(d.hash)} onClick={() => onNavigate(d.root, d.hash)} onKeyDown={(e) => e.key === 'Enter' && onNavigate(d.root, d.hash)}>{shortHash(d.hash)}</a>{' '}
          {userName(d.author)} <Email address={d.author.email} /> {when(d.authorTime)}
        </div>
        {(other || otherTime) && (
          <div className="secondary">
            {other ? (
              <>
                {tr('committed by', '提交者')} {userName(d.committer)} <Email address={d.committer.email} />
                {otherTime && ` ${when(d.commitTime)}`}
              </>
            ) : tr(`committed ${when(d.commitTime)}`, `提交于 ${when(d.commitTime)}`)}
          </div>
        )}
        {signature?.icon && (
          <div className="log-details-signature secondary" {...tip(<SignatureTip text={signature.text} signer={signature.signer} fingerprint={signature.fingerprint} />)}>
            <Icon name={signature.icon} /> {signature.text}
          </div>
        )}
      </div>
      <Refs refs={d.refs} />
      <ContainingBranches root={d.root} hash={d.hash} />
    </section>
  );
}

/** 只对形似邮箱的内容生成链接；其余按文本显示。 */
function Email({ address }: { address: string }) {
  if (!address) return null;
  if (!/^[^\s<>"'?&%]+@[^\s<>"'?&%]+$/.test(address)) return <>{`<${address}>`}</>;
  return <Link href={`mailto:${address}`} external={false}>{`<${address}>`}</Link>;
}

function Refs({ refs }: { refs: RefLabel[] }) {
  const branches = refs.filter((r) => r.kind !== 'tag');
  const tags = refs.filter((r) => r.kind === 'tag');
  return (
    <>
      <RefLine refs={branches} />
      <RefLine refs={tags} />
    </>
  );
}

/** 一行引用；每种类型只有第一个带图标。 */
function RefLine({ refs }: { refs: RefLabel[] }) {
  if (!refs.length) return null;
  const seen = new Set<RefKind>();
  const shown = refs.slice(0, MAX_REFS);
  return (
    <div className="log-details-refs">
      {shown.map((r, i) => {
        const first = !seen.has(r.kind);
        seen.add(r.kind);
        return (
          <span key={`${r.kind}:${r.name}`} className="log-details-ref">
            {first && <RefIcon kinds={shown.filter((x) => x.kind === r.kind).length > 1 ? [r.kind, r.kind] : [r.kind]} size={14} />}
            {r.name}{i < shown.length - 1 && ','}
          </span>
        );
      })}
      {refs.length > MAX_REFS && <span className="secondary">{tr(`... ${refs.length - MAX_REFS} more`, `… 另有 ${refs.length - MAX_REFS} 个`)}</span>}
    </div>
  );
}

let taskSeq = 0;

function ContainingBranches({ root, hash }: CommitId) {
  const [state, setState] = useState<{ list: string[] | null; error?: string }>({ list: null });
  const [expanded, setExpanded] = useState(false);
  const [width, setWidth] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const size = useSettings((s) => s.appearance.uiFontSize);
  const refsKey = useRefsKey([{ root, hash }]);

  useEffect(() => {
    let done = false;
    const taskId = `log-contains-${Date.now().toString(36)}-${++taskSeq}`;
    // 命中后端缓存时很快；连续切换提交时避免无用计算。
    const t = setTimeout(() => {
      rpc('log.containingBranches', { root, hash, taskId }).then(
        (r) => {
          if (!done) setState({ list: [...r.local, ...r.remote] });
          done = true;
        },
        (e) => {
          const err = toRpcError(e);
          if (!done && !err.canceled) setState({ list: null, error: err.message });
          done = true;
        },
      );
    }, DEBOUNCE);
    return () => {
      clearTimeout(t);
      if (!done) rpc('app.cancelTask', { taskId }).catch(() => {});
      done = true;
    };
  }, [root, hash, refsKey]);

  useLayoutEffect(() => {
    const el = box.current!;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const { list, error } = state;
  let content: React.ReactNode;
  if (error) content = <span className="log-error">{tr('Cannot load containing branches:', '无法加载包含此提交的分支：')} {error}</span>;
  else if (!list) content = <span className="secondary">{tr('In branches: loading…', '所在分支：正在加载…')} <Spinner /></span>;
  else if (!list.length) content = <span className="secondary">{tr('Not in any branch', '不在任何分支中')}</span>;
  else {
    const label = tr(list.length === 1 ? 'In 1 branch:' : `In ${list.length} branches:`, `在 ${list.length} 个分支中：`);
    if (expanded)
      content = (
        <>
          <span className="secondary">{label}</span> <ActionLink onClick={() => setExpanded(false)}>{tr('Hide', '收起')}</ActionLink>
          <div className="log-details-branches">{list.map((b) => <div key={b}>{b}</div>)}</div>
        </>
      );
    else {
      const all = tr('Show all', '全部显示');
      const n = fitCount(list, width - textWidth(`${label} … ${all} `, size), (s) => textWidth(s, size));
      content = (
        <>
          <span className="secondary">{label}</span> {list.slice(0, n).join(', ')}
          {n < list.length && <>… <ActionLink onClick={() => setExpanded(true)}>{all}</ActionLink></>}
        </>
      );
    }
  }
  return <div ref={box} className="log-details-contains">{content}</div>;
}

/** 一行内能放下的分支数，至少一个。 */
export function fitCount(list: readonly string[], width: number, measure: (s: string) => number): number {
  let used = 0;
  let n = 0;
  for (const b of list) {
    used += measure(`${b}, `);
    if (n && used > width) break;
    n++;
  }
  return n;
}
