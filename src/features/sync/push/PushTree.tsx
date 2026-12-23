/** Push 对话框左侧：仓库（来源 → 远程 : 目标）与待推提交。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, Ref } from 'react';
import { rpc } from '@/api/client';
import type { LogCommit, Root } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { tr } from '@/i18n';
import { services } from '@/services';
import { useProject } from '@/state/project';
import { ActionLink, Badge, Checkbox, choose, ComboBox, isIme, openMenuAt, Spinner, tip } from '@/ui';
import { Tree } from '@/ui/tree';
import type { NodeView, TreeHandle, TreeState } from '@/ui/tree';
import { formatDateTime } from '../common';
import { defineRemote } from './DefineRemoteDialog';
import { cleanBranch, finishBranch, offersUpstream, rowProblem, sourceLabel } from './model';
import type { PushModel, RepoRow } from './model';

export type PushNode =
  | { type: 'repo'; id: string; row: RepoRow; children: PushNode[] }
  | { type: 'commit'; id: string; row: RepoRow; commit: LogCommit; children?: undefined }
  | { type: 'more'; id: string; row: RepoRow; children?: undefined };

export function buildNodes(rows: RepoRow[]): PushNode[] {
  return rows.map((row): PushNode => {
    const commits = row.preview?.commits ?? [];
    const children: PushNode[] = commits.slice(0, row.shown).map((commit) => ({ type: 'commit', id: `${row.root}\u0000${commit.hash}`, row, commit }));
    if (commits.length > row.shown) children.push({ type: 'more', id: `${row.root}\u0000more`, row });
    return { type: 'repo', id: row.root, row, children };
  });
}

/** 完整提交消息只在悬停时才需要。 */
function CommitTip({ commit }: { commit: LogCommit }) {
  const [message, setMessage] = useState(commit.subject);
  useEffect(() => {
    let alive = true;
    rpc('log.details', { commits: [{ root: commit.root, hash: commit.hash }] }).then((d) => alive && d[0] && setMessage(d[0].message.trim()), () => {});
    return () => {
      alive = false;
    };
  }, [commit.root, commit.hash]);
  return (
    <div className="push-tip">
      <div>{`${commit.hash.slice(0, 8)}  ${formatDateTime(commit.authorTime)}  `}{tr(`by ${commit.author.name}`, `作者 ${commit.author.name}`)}</div>
      <div className="push-tip-message">{message}</div>
      <div className="push-tip-hint">{tr('Select to show commit details', '选中以显示提交详情')}</div>
    </div>
  );
}

function TargetEditor({ model, row }: { model: PushModel; row: RepoRow }) {
  const [branch, setBranch] = useState(row.target?.branch ?? '');
  const [upstream, setUpstream] = useState(row.setUpstream);
  const [error, setError] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  const remote = row.target!.remote;
  const branches = useProject((s) => s.repos.find((r) => r.root === row.root)?.remoteBranches);
  const options = useMemo(() => (branches ?? []).filter((b) => b.remote === remote).map((b) => b.shortName), [branches, remote]);

  useEffect(() => {
    // 编辑全部目标时只聚焦第一个。
    if (model.use.getState().editing[0] !== row.root) return;
    input.current?.focus();
    input.current?.select();
  }, [model, row.root]);

  const refocusTree = () => requestAnimationFrame(() => document.activeElement === document.body && document.querySelector<HTMLElement>('.push-tree')?.focus());
  const finish = (): boolean => {
    if (done.current) return true;
    const name = finishBranch(branch);
    if (!name) {
      setError(true);
      return false;
    }
    done.current = true;
    model.commitEdit(row.root, name, upstream && offersUpstream(row, { remote, branch: name }));
    refocusTree();
    return true;
  };

  return (
    <span
      className="push-editor"
      data-no-select
      onBlur={(e) => {
        // 切换到其他应用时输入框仍是活动元素，不算离开。
        if (e.currentTarget.contains(e.relatedTarget) || document.activeElement === e.target) return;
        // 焦点移到别处等同结束编辑；为空时放弃修改。
        if (!finishBranch(branch)) model.cancelEdit();
        else finish();
      }}
      onKeyDown={(e) => {
        // 树的方向键、空格与对话框的 Enter 都不应响应输入框内的按键。
        e.stopPropagation();
        if (e.defaultPrevented || isIme(e.nativeEvent)) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          finish();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.nativeEvent.stopPropagation();
          done.current = true;
          model.cancelEdit();
          refocusTree();
        }
      }}
    >
      <ComboBox
        ref={input}
        value={branch}
        onChange={(v) => (setBranch(cleanBranch(v)), setError(false))}
        options={options}
        aria-label={tr('Target branch', '目标分支')}
        error={error ? tr(`Please, specify not empty remote push path for repository ${row.name}.`, `请为仓库 ${row.name} 指定远程目标分支。`) : undefined}
      />
      {offersUpstream(row, { remote, branch: finishBranch(branch) }) && (
        <span
          className="push-upstream"
          onMouseDown={(e) => {
            // 树会在按下时抢走焦点，使编辑提前结束、勾选丢失。
            e.preventDefault();
            e.stopPropagation();
          }}
        >
          <Checkbox checked={upstream} onChange={setUpstream}>{tr('Set upstream', '设为上游')}</Checkbox>
        </span>
      )}
    </span>
  );
}

const DEFINE = '\u0000define';

function RepoLine({ model, row, multi, editing }: { model: PushModel; row: RepoRow; multi: boolean; editing: boolean }) {
  const repo = useProject((s) => s.repos.find((r) => r.root === row.root));
  const anchor = useRef<HTMLSpanElement>(null);
  const remotes = repo?.remotes ?? [];
  const problem = rowProblem(row);
  // 目标本身无效（例如分支名不合法）时仍要能再次编辑。
  const targetShown = !!row.target && (!problem || !!row.error);

  const define = async () => {
    const name = await defineRemote(row.root);
    if (name) model.remoteDefined(row.root, name);
  };
  const pickRemote = async () => {
    const v = await choose({
      anchor: anchor.current,
      items: [...remotes.map((r) => ({ value: r.name, text: r.name })), { value: DEFINE, text: tr('Define remote', '定义远程'), separatorAbove: true }],
      selected: row.target?.remote,
    });
    if (v === DEFINE) await define();
    else if (v) model.setRemote(row.root, v);
  };
  const label = row.preview?.newBranch
    ? row.setUpstream && offersUpstream(row) ? tr('New & Upstream', '新建并设为上游') : tr('New', '新建')
    : row.setUpstream && offersUpstream(row) ? tr('Upstream', '上游') : null;

  return (
    <span
      className={`push-repo${multi && !row.checked ? ' push-off' : ''}${editing ? ' push-editing' : ''}`}
      onKeyDown={(e) => {
        // 焦点在链接上时，Enter 与空格按下链接自身，而不是推送或切换勾选。
        if ((e.key === 'Enter' || e.key === ' ') && (e.target as Element).closest('button, a')) e.stopPropagation();
      }}
    >
      {multi && <span className="push-name ellipsis">{row.name}</span>}
      {!row.fresh && <span className="push-source ellipsis" {...tip(sourceLabel(row, repo), { onlyIfTruncated: true })}>{sourceLabel(row, repo)}</span>}
      {!row.fresh && <span className="push-sep">→</span>}
      {!row.fresh && !row.loading && !remotes.length ? (
        <ActionLink onClick={() => void define()}>{tr('Define remote', '定义远程')}</ActionLink>
      ) : targetShown ? (
        <>
          <span ref={anchor}>
            <ActionLink onClick={() => void pickRemote()}>{row.target!.remote}</ActionLink>
          </span>
          <span className="push-sep">:</span>
          {editing ? <TargetEditor key={row.target!.remote} model={model} row={row} /> : <ActionLink className="push-target ellipsis" tooltip={row.target!.branch} onClick={() => model.edit([row.root])}>{row.target!.branch}</ActionLink>}
          {!editing && !row.loading && label && <Badge kind="tag">{label}</Badge>}
        </>
      ) : null}
      {row.loading && <Spinner />}
      {!row.loading && problem && (row.fresh || remotes.length > 0 || row.error) && <span className="push-error">{problem}</span>}
    </span>
  );
}

export interface PushTreeProps {
  model: PushModel;
  state: TreeState;
  multi: boolean;
  onSelect: (nodes: PushNode[]) => void;
  handleRef: Ref<TreeHandle<PushNode>>;
}

export function PushTree({ model, state, multi, onSelect, handleRef }: PushTreeProps) {
  const rows = model.use((s) => s.rows);
  const editing = model.use((s) => s.editing);
  const nodes = useMemo(() => buildNodes(rows), [rows]);

  const view = useCallback(
    (n: PushNode): NodeView => {
      if (n.type === 'repo')
        return {
          icon: <RepoLine model={model} row={n.row} multi={multi} editing={editing.includes(n.row.root)} />,
          text: [],
          check: multi ? { state: n.row.checked ? 'on' : 'off', disabled: n.row.fresh } : null,
        };
      const off = multi && !n.row.checked ? 'push-off' : undefined;
      if (n.type === 'more') return { text: [{ text: '...', onClick: () => model.showMore(n.row.root), tooltip: tr('Show more commits', '显示更多提交') }], className: off };
      return { text: [{ text: n.commit.subject || tr('<no message>', '<无消息>'), main: true }], tooltip: <CommitTip commit={n.commit} />, className: off };
    },
    [model, multi, editing],
  );

  const targets = (selected: PushNode[]): Root[] => {
    const own = [...new Set(selected.map((n) => n.row.root))];
    return own.length ? own : [rows[0]?.root];
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>, selected: PushNode[]) => {
    if (e.key === 'F2') {
      e.preventDefault();
      model.edit(e.altKey ? rows.map((r) => r.root) : targets(selected).slice(0, 1));
    } else if (e.key === 'Enter') {
      // 交给对话框的默认按钮（见 data-dialog-enter），不展开折叠。
      e.preventDefault();
    } else if (e.key === ' ' && multi && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      model.toggle(targets(selected));
    }
  };
  const contextMenu = ({ x, y, node }: { x: number; y: number; node: PushNode | null }) => {
    if (!node) return;
    const { root } = node.row;
    const rect = new DOMRect(x, y, 0, 0);
    if (node.type === 'commit') {
      const picked = nodes.flatMap((n) => n.children ?? []).flatMap((c) => (c.type === 'commit' && state.selected.has(c.id) ? [c.commit] : []));
      const commits = picked.length ? picked : [node.commit];
      openMenuAt(rect, [
        { text: tr('Copy Revision Number', '复制修订号'), icon: 'copy', disabled: !hasService('copyToClipboard'), run: () => services.copyToClipboard(commits.map((c) => c.hash).join(' ')) },
        { text: tr('Create Patch…', '创建补丁…'), icon: 'patch', disabled: !hasService('createPatch'), run: () => services.createPatch({ kind: 'commits', commits: commits.map((c) => ({ root: c.root, hash: c.hash })) }, `${commits[0].hash.slice(0, 8)}.patch`) },
      ]);
    } else if (node.type === 'repo') {
      openMenuAt(rect, [{ text: tr('Edit Target', '编辑目标'), shortcut: 'F2', disabled: !node.row.target, run: () => model.edit([root]) }]);
    }
  };

  return (
    <Tree
      roots={nodes}
      view={view}
      state={state}
      defaultExpanded
      showRootHandles={multi}
      searchText={(n) => (n.type === 'commit' ? n.commit.subject : n.type === 'repo' ? n.row.name : '')}
      onToggleCheck={multi ? (list) => model.toggle([...new Set(list.map((n) => n.row.root))]) : undefined}
      onSelectionChange={onSelect}
      onKeyDown={onKeyDown}
      onContextMenu={contextMenu}
      onActivate={() => false}
      autoFocus
      className="push-tree"
      ariaLabel={tr('Commits to push', '待推送的提交')}
      dataAttrs={{ 'data-dialog-enter': true }}
      handleRef={handleRef}
    />
  );
}
