/** 右上的改动文件面板。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { registerActions, type Action, type Shortcut } from '@/actions/registry';
import { rpc, toRpcError } from '@/api/client';
import type { CommitFiles, Hash, LogRow } from '@/api/contract';
import { OCCURRENCE, QUICK_PREVIEW, goOccurrence, occurrence } from '@/app/actions/occurrence';
import { guard, hasService } from '@/app/serviceUtil';
import { tr } from '@/i18n';
import { services, type DiffRequest, type Services } from '@/services';
import { patchSettings, useSettings, useUiState } from '@/state/settings';
import { runTask } from '@/state/tasks';
import { EmptyState, openMenuAt, ProgressBar, Toolbar } from '@/ui';
import type { MenuEntry } from '@/ui';
import { ChangesTree, useChangesTree, type ChangesGroup, type ChangesTreeController } from '@/ui/changes';
import { changeToDiffFile } from '../diff/request';
import { affects, byVersions, diffFileOf, movedOnly, ownChanges, parentChanges, zipChanges, type LogChange } from './changes';
import { checkEdits, editBlocked } from './editCheck';
import { shorten, shortHash } from './format';
import type { LogModel } from './model';
import { commitKey } from './source';
import { getTabProp, setTabProp, useTabProp } from './tabs';
import { layoutMenu } from './viewMenus';

const LIMIT = 50_000;
const DEBOUNCE = 80;
const SHOW_PROGRESS = 300;
const CACHE = 60;

/** 提交内容不会变，切换标签或来回选择时不必重读。 */
const cache = new Map<string, CommitFiles>();
function remember(files: CommitFiles[]) {
  for (const f of files) cache.set(commitKey(f.root, f.hash), f);
  for (const k of cache.keys()) {
    if (cache.size <= Math.max(CACHE, files.length)) break;
    cache.delete(k);
  }
}

type Files = { status: 'ready'; files: CommitFiles[]; key: string } | { status: 'error'; message: string; key: string };

let seq = 0;
function useFiles(commits: readonly LogRow[], attempt: number): { files: Files | null; slow: boolean; key: string } {
  const key = commits.map((c) => commitKey(c.root, c.hash)).join('\u0001');
  const [files, setFiles] = useState<Files | null>(null);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    const hit = commits.map((c) => cache.get(commitKey(c.root, c.hash)));
    if (hit.every(Boolean)) return setFiles({ status: 'ready', files: hit as CommitFiles[], key });
    let alive = true;
    let sent = false;
    const taskId = `log-files-${Date.now().toString(36)}-${++seq}`;
    const progress = setTimeout(() => setSlow(true), SHOW_PROGRESS);
    const finish = () => {
      clearTimeout(progress);
      sent = false;
      if (alive) setSlow(false);
    };
    const timer = setTimeout(() => {
      sent = true;
      rpc('log.files', { commits: commits.map(({ root, hash }) => ({ root, hash })), taskId }).then(
        (list) => {
          finish();
          // 浅克隆边界会改变，空结果不缓存。
          remember(list.filter((f) => f.groups.some((g) => g.changes.length)));
          if (alive) setFiles({ status: 'ready', files: list, key });
        },
        (e) => {
          finish();
          const err = toRpcError(e);
          if (alive && !err.canceled) setFiles({ status: 'error', message: err.message, key });
        },
      );
    }, DEBOUNCE);
    return () => {
      alive = false;
      clearTimeout(timer);
      clearTimeout(progress);
      if (sent) rpc('app.cancelTask', { taskId }).catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, attempt]);
  return { files, slow, key };
}

interface Props {
  model: LogModel;
  onPreview: (r: DiffRequest | null) => void;
}

const NONE: LogChange[] = [];

export function ChangesPanel({ model, onPreview }: Props) {
  const selected = model.state((s) => s.selected);
  const total = model.state((s) => s.selectedCount);
  const paths = model.state((s) => s.filter.paths);
  const onlyAffected = useTabProp(model.id, 'onlyAffected');
  const showParents = useSettings((s) => s.log.showChangesFromParents);
  const preview = useSettings((s) => s.log.showDiffPreview);
  const [grouping, setGrouping] = useUiState('log.changesGrouping', { directory: true, repository: true });
  const [hideMoved, setHideMoved] = useUiState('log.changesHideMoved', false);
  const [attempt, setAttempt] = useState(0);
  const [anyway, setAnyway] = useState('');
  const { files, slow, key } = useFiles(selected, attempt);
  const tree = useChangesTree();
  const root = useRef<HTMLDivElement>(null);

  const filtering = onlyAffected && !!paths?.length;
  const merge = selected.length === 1 && selected[0].parents.length > 1;

  const content = useMemo(() => {
    if (files?.status !== 'ready' || !files.files.length) return { items: NONE, all: NONE, groups: undefined, big: null };
    const largest = Math.max(...files.files.map((f) => f.groups[0]?.changes.length ?? 0));
    if (largest > LIMIT && anyway !== files.key) return { items: NONE, all: NONE, groups: undefined, big: { count: largest, one: files.files.length === 1 } };
    const keep = (l: LogChange[]) => (filtering || hideMoved ? l.filter((c) => (!filtering || affects(c, paths!)) && !(hideMoved && movedOnly(c))) : l);
    if (files.files.length > 1) {
      // 后端按请求次序返回，即新到旧。
      const all = zipChanges([...files.files].reverse());
      return { items: keep(all), all, groups: undefined, big: null };
    }
    const [f] = files.files;
    const all = ownChanges(f);
    const items = keep(all);
    if (f.groups.length < 2 || !showParents) return { items, all, groups: undefined, big: null };
    const groups = parentChanges(f).map((g, i): ChangesGroup => {
      const subject = model.source.cached(f.root, g.parent)?.subject;
      return { id: `parent-${i}`, kind: 'custom', title: tr(`Changes to ${shortHash(g.parent)}`, `相对 ${shortHash(g.parent)} 的更改`) + (subject ? ` ${shorten(subject, 50)}` : ''), items: keep(g.items), expandByDefault: false };
    });
    return { items, all, groups, big: null };
  }, [files, filtering, hideMoved, paths, showParents, anyway, model]);

  const request = useCallback((): DiffRequest | null => {
    const chain = tree.diffChain();
    if (!chain.items.length) return null;
    const files = (chain.items as LogChange[]).map(diffFileOf);
    const name = files[chain.index]?.path.split('/').pop();
    return {
      key: 'log-diff', place: 'log', files, index: chain.index,
      title: name ? tr(`Repository Diff: ${name}`, `仓库差异：${name}`) : tr('Repository Diff', '仓库差异'),
      onNavigate: (i) => {
        const item = chain.items[i];
        if (item) tree.selectItem(item);
      },
    };
  }, [tree]);

  const openDiff = useCallback(() => {
    const r = request();
    if (r && hasService('openDiff')) services.openDiff(r);
  }, [request]);

  // 预览开启时双击由预览显示，关闭时打开标签。
  const onOpen = () => {
    if (preview) onPreview(request());
    else openDiff();
  };
  const publish = useCallback(() => {
    onPreview(preview ? request() : null);
    if (hasService('updateDiffPreview')) {
      const r = request();
      if (r) services.updateDiffPreview(r);
    }
  }, [preview, request, onPreview]);
  // 树在布局阶段更新节点，之后再取差异链。
  useEffect(publish, [publish, content]);

  useEffect(() => {
    const handle = { openDiff };
    model.changes = handle;
    return () => {
      if (model.changes === handle) model.changes = null;
    };
  }, [model, openDiff]);

  const getPicked = () => tree.selectedItems() as LogChange[];
  const ctx = useRef({ model, tree, selected, all: content.all, paths, getPicked });
  ctx.current = { model, tree, selected, all: content.all, paths, getPicked };
  const actions = useMemo(() => changeActions(() => ctx.current), []);
  // 只有焦点所在日志标签的动作有意义：聚焦时登记，后登记者生效。
  const release = useRef<(() => void) | null>(null);
  const attach = () => {
    release.current?.();
    release.current = registerActions(...actions);
  };
  useEffect(() => {
    release.current = registerActions(...actions);
    return () => release.current?.();
  }, [actions]);

  const menu = async (): Promise<MenuEntry[]> => {
    if (selected.length === 1) await checkEdits(selected, ['splitChanges']);
    const reason = splitReason(ctx.current) ?? undefined;
    return [
      'log.changes.compareLocal', 'log.changes.compareBeforeLocal', 'log.changes.editSource', 'log.changes.openRevision', '-',
      'log.changes.revert', 'log.changes.cherryPick',
      { action: 'log.changes.extract', disabledReason: reason }, { action: 'log.changes.drop', disabledReason: reason },
      'log.changes.createPatch', 'log.changes.get', 'log.changes.history',
      { text: tr('Show Changes to Parents', '显示相对父提交的更改'), checked: showParents, run: () => patchSettings({ log: { showChangesFromParents: !showParents } }) },
    ];
  };

  const empty = () => {
    if (!total) return tr('Select commit to view changes', '选择提交以查看更改');
    // 空字符串：读取期间保持空白，不能显示成“没有更改”。
    if (!files || files.key !== key) return '';
    if (files.status === 'error') return <EmptyState lines={[tr('Error loading changes', '加载更改出错'), files.message, { link: tr('Refresh', '刷新'), onClick: () => setAttempt(attempt + 1) }]} />;
    if (content.big) {
      const { count, one } = content.big;
      return <EmptyState lines={[one ? tr(`This commit has ${count} changes`, `此提交有 ${count} 处更改`) : tr(`One of the selected commits has ${count} changes`, `所选提交中有一个包含 ${count} 处更改`), { link: tr('Show anyway', '仍然显示'), onClick: () => setAnyway(files.key) }]} />;
    }
    if (hideMoved && content.all.length && content.all.every(movedOnly)) return <EmptyState lines={[tr('All files were moved without changes.', '所有文件都只是移动。'), { link: tr('Show moved files', '显示仅移动的文件'), onClick: () => setHideMoved(false) }]} />;
    if (filtering && content.all.length) return <EmptyState lines={[tr('No changes that affect selected paths.', '没有影响所选路径的更改。'), { link: tr('Show changes for all paths', '显示所有路径的更改'), onClick: () => setTabProp(model.id, 'onlyAffected', false) }]} />;
    if (merge) return <EmptyState lines={[tr('No merged conflicts.', '没有合并冲突。'), { link: tr('Show changes to parents', '显示相对父提交的更改'), onClick: () => void patchSettings({ log: { showChangesFromParents: true } }) }]} />;
    return tr('No changes', '没有更改');
  };

  const viewMenu = (): MenuEntry[] => [
    { header: tr('Group By', '分组方式') },
    { text: tr('Directory', '目录'), checked: grouping.directory, run: () => setGrouping({ ...grouping, directory: !grouping.directory }) },
    { text: tr('Repository', '仓库'), checked: grouping.repository, run: () => setGrouping({ ...grouping, repository: !grouping.repository }) },
    { header: tr('Hide Files', '隐藏文件') },
    { text: tr('Moved without changes', '仅移动'), checked: hideMoved, run: () => setHideMoved(!hideMoved) },
    ...layoutMenu(model),
  ];

  return (
    <div className="log-changes" ref={root} data-context="log.changes" onFocus={attach} aria-busy={slow}>
      <Toolbar
        label={tr('Changed files', '更改的文件')}
        items={[
          'log.changes.revert',
          'log.changes.history',
          { icon: 'filter', text: tr('Show Only Affected Changes', '仅显示受影响的更改'), checked: onlyAffected, disabled: !paths?.length, run: () => setTabProp(model.id, 'onlyAffected', !getTabProp(model.id, 'onlyAffected')) },
          { icon: 'viewOptions', text: tr('View Options', '视图选项'), key: 'view', menu: viewMenu },
          '-',
          { icon: 'expandAll', text: tr('Expand All', '全部展开'), run: () => tree.tree?.expandAll() },
          { icon: 'collapseAll', text: tr('Collapse All', '全部折叠'), run: () => tree.tree?.collapseAll() },
        ]}
      />
      <div className="log-progress">{slow && <ProgressBar value={null} />}</div>
      <div className="log-grow">
        <ChangesTree
          controller={tree}
          items={content.items}
          groups={content.groups}
          grouping={grouping}
          onOpen={onOpen}
          onSelectionChange={publish}
          onContextMenu={(e) => tree.selectedItems().length && openMenuAt({ left: e.x, top: e.y, right: e.x, bottom: e.y }, menu)}
          empty={empty()}
          ariaLabel={tr('Changed files', '更改的文件')}
        />
      </div>
    </div>
  );
}

interface ChangeCtx {
  model: LogModel;
  tree: ChangesTreeController;
  selected: readonly LogRow[];
  all: readonly LogChange[];
  getPicked: () => LogChange[];
}

/** 提取/丢弃所选更改只对单个普通提交、且未选中全部文件时可用。 */
function splitReason(c: ChangeCtx): string | null {
  if (c.selected.length !== 1) return tr('Select a single commit', '请选择单个提交');
  if (c.getPicked().length >= c.all.length) return tr('All changes of the commit are selected', '已选中该提交的全部更改');
  return editBlocked(c.selected, 'splitChanges');
}

/** get 返回 null 表示面板没有显示；此时动作仍登记着，供键位设置页列出。 */
export function changeActions(get: () => ChangeCtx | null): Action[] {
  const busy = new Set<string>();
  const make = (id: string, en: string, zh: string, o: { icon?: string; shortcut?: Shortcut; needs?: keyof Services; anySelection?: boolean; enabled?: (c: ChangeCtx, items: LogChange[]) => boolean; run: (items: LogChange[], c: ChangeCtx) => unknown }): Action => ({
    id: `log.changes.${id}`,
    text: () => tr(en, zh),
    icon: o.icon,
    shortcut: o.shortcut,
    context: 'log.changes',
    isEnabled: () => {
      const c = get();
      if (!c) return false;
      const items = c.getPicked();
      return (o.anySelection || items.length > 0) && !busy.has(id) && (!o.needs || hasService(o.needs)) && (o.enabled?.(c, items) ?? true);
    },
    run: async () => {
      const c = get();
      if (!c) return;
      busy.add(id);
      try {
        await guard(tr(en, zh).replace(/…$/, ''), () => o.run(c.getPicked(), c));
      } finally {
        busy.delete(id);
      }
    },
  });
  const one = (_c: ChangeCtx, items: LogChange[]) => items.length === 1;
  const local = (items: LogChange[], side: 'before' | 'after') => {
    const files = items.flatMap((c) => {
      const rev = side === 'after' ? c.data.right : c.data.left;
      const path = side === 'after' ? c.path : (c.oldPath ?? c.path);
      const missing = side === 'after' ? c.status === 'deleted' : c.status === 'added' || !rev;
      return [changeToDiffFile(c.root, { path: c.path, ...(path !== c.path ? { oldPath: path } : null), status: missing ? 'added' : 'modified', submodule: c.submodule }, { kind: 'revision', rev: rev ?? '' }, { kind: 'worktree' })];
    });
    const name = files[0].path.split('/').pop();
    // 两种比较可以同时开着，标题要能看出是哪一侧。
    const h = shortHash(items[0].data.right);
    const title = side === 'after' ? tr(`${name} (${h}) vs Local`, `${name}（${h}）与本地`) : tr(`${name} (before ${h}) vs Local`, `${name}（${h} 之前）与本地`);
    services.openDiff({ key: `log-local-diff:${side}`, title, place: 'log', files, index: 0 });
  };
  const apply = (kind: 'revert' | 'cherryPick' | 'drop' | 'extract' | 'getFromRevision') => async (items: LogChange[]) => {
    for (const g of byVersions(items)) await services.commitChangesAction(kind, g.root, g.right, g.files, g.left ?? undefined);
  };
  const splittable = (c: ChangeCtx) => !splitReason(c);
  const need = 'commitChangesAction' as const;
  // 工具栏也在此作用域内，按钮上的空格仍应按下按钮。
  const inTree = (c: ChangeCtx) => !!c.tree.tree?.root()?.contains(document.activeElement);
  return [
    make('quickPreview', 'Quick Preview', '快速预览', { shortcut: QUICK_PREVIEW, needs: 'openDiff', enabled: inTree, run: (_i, c) => c.model.changes?.openDiff() }),
    make('nextOccurrence', 'Next Occurrence', '下一处', { icon: 'down', shortcut: OCCURRENCE.next, anySelection: true, enabled: (c) => !!occurrence(c.tree, 1), run: (_i, c) => goOccurrence(c.tree, 1) }),
    make('previousOccurrence', 'Previous Occurrence', '上一处', { icon: 'up', shortcut: OCCURRENCE.previous, anySelection: true, enabled: (c) => !!occurrence(c.tree, -1), run: (_i, c) => goOccurrence(c.tree, -1) }),
    make('compareLocal', 'Compare with Local', '与本地比较', { icon: 'diff', needs: 'openDiff', run: (i) => local(i, 'after') }),
    make('compareBeforeLocal', 'Compare Before with Local', '将之前版本与本地比较', { needs: 'openDiff', enabled: (_c, i) => i.some((c) => c.data.left !== null), run: (i) => local(i, 'before') }),
    make('editSource', 'Edit Source', '编辑源文件', { icon: 'edit', needs: 'editSource', shortcut: { mac: ['F4', 'Mod+Down'], win: 'F4' }, enabled: (_c, i) => i.some((c) => c.status !== 'deleted'), run: (i) => i.filter((c) => c.status !== 'deleted').slice(0, 10).forEach((c) => services.editSource({ root: c.root, path: c.path })) }),
    make('openRevision', 'Open Repository Version', '打开仓库版本', {
      needs: 'openFile',
      run: (i) => i.slice(0, 10).forEach((c) => {
        const gone = c.status === 'deleted';
        const rev: Hash | null = gone ? c.data.left : c.data.right;
        if (rev) services.openFile({ ref: { kind: 'revision', root: c.root, rev, path: gone ? (c.oldPath ?? c.path) : c.path } });
      }),
    }),
    make('revert', 'Revert Selected Changes', '还原所选更改', { icon: 'revertChange', needs: need, run: apply('revert') }),
    make('cherryPick', 'Cherry-Pick Selected Changes', '拣选所选更改', { icon: 'cherryPick', needs: need, run: apply('cherryPick') }),
    make('extract', 'Extract Selected Changes to Separate Commit…', '将所选更改提取为单独提交…', { needs: need, enabled: splittable, run: apply('extract') }),
    make('drop', 'Drop Selected Changes', '丢弃所选更改', { needs: need, enabled: splittable, run: apply('drop') }),
    make('createPatch', 'Create Patch…', '创建补丁…', { icon: 'patch', needs: 'createPatch', enabled: (_c, i) => byVersions(i).length === 1, run: (i, c) => {
      const [g] = byVersions(i);
      const paths = [...new Set(g.files.flatMap((f) => (f.oldPath ? [f.oldPath, f.path] : [f.path])))];
      return services.createPatch({ kind: 'commitFiles', root: g.root, hash: g.right, parent: g.left, paths }, c.selected[0]?.subject ?? '');
    } }),
    make('get', 'Get', '获取', { icon: 'download', needs: need, run: apply('getFromRevision') }),
    make('history', 'History Up to Here', '到此为止的历史', { icon: 'history', needs: 'openFileHistory', enabled: one, run: ([c]) => services.openFileHistory({ root: c.root, path: c.path }, { startRev: c.status === 'deleted' ? (c.data.left ?? c.data.right) : c.data.right }) }),
  ];
}

/** 不经过日志界面直接打开某个提交的差异，供其他功能调用。 */
export async function showCommitDiff(root: string, hash: Hash, path?: string) {
  await guard(tr('Cannot show the diff', '无法显示差异'), async () => {
    const [f] = await runTask(tr('Loading changes…', '正在加载更改…'), (taskId) => rpc('log.files', { commits: [{ root, hash }], taskId }));
    if (!f) return;
    const own = ownChanges(f);
    // 合并提交自身没有冲突更改时改看相对第一父提交的更改。
    const list = own.length || f.groups.length < 2 ? own : parentChanges(f)[0].items;
    const at = path === undefined ? 0 : Math.max(0, list.findIndex((c) => c.path === path || c.oldPath === path));
    const name = list[at]?.path.split('/').pop();
    services.openDiff({ key: `commit-diff:${root}:${hash}`, title: name ? `${name} (${shortHash(hash)})` : shortHash(hash), place: 'log', files: list.map(diffFileOf), index: at });
  });
}
