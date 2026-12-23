/** 文件工具窗口：项目文件树，以及 “Show Repository at Revision” 打开的只读树。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { shortcutText } from '@/actions/registry';
import { rpc } from '@/api/client';
import type { FileId, FileStatus, Hash, Root } from '@/api/contract';
import { currentFile } from '@/app/actions/git';
import { joinPath } from '@/app/paths';
import { ToolWindowActions } from '@/app/toolWindowContext';
import { tr } from '@/i18n';
import { isMac, isWindows } from '@/platform';
import { services } from '@/services';
import { fileKey, useChanges } from '@/state/changes';
import { activateToolWindow, useLayout } from '@/state/layout';
import { notifyError } from '@/state/notifications';
import { getRepo, useProject } from '@/state/project';
import { patchSettings, useSettings, useUiState } from '@/state/settings';
import { Icon, IconButton, Spinner, Tabs, fileIcon, openMenuAt } from '@/ui';
import type { MenuEntry } from '@/ui';
import { statusColor } from '@/ui/changes';
import { Tree, TreeState } from '@/ui/tree';
import type { NodeView, TreeHandle } from '@/ui/tree';
import { comparePair, gitSubmenu, twoFiles } from './fileMenu';
import { openDirectoryCompare } from './compare';
import { buildTree, FileTreeSource, isDirectory, nodeId } from './fileTree';
import type { FileNode } from './fileTree';
import { shortHash } from './format';
import { revText } from './open';
import { againstLocal, requestOf } from './requests';
import { useTreeTarget } from './target';
import type { FileTarget } from './target';
import './history.css';

interface RevisionTree {
  id: string;
  root: Root;
  hash: Hash;
  title: string;
  source: FileTreeSource;
  state: TreeState;
}

const useTrees = create<{ trees: RevisionTree[]; active: string }>(() => ({ trees: [], active: 'project' }));

export async function browseRevision(root: Root, rev: string) {
  let hash: Hash | null = null;
  try {
    hash = await rpc('repo.resolve', { root, rev });
  } catch (e) {
    notifyError(tr('Show Repository at Revision', '显示修订处的仓库'), e);
    return;
  }
  if (!hash) {
    notifyError(tr('Show Repository at Revision', '显示修订处的仓库'), new Error(tr(`Unknown revision ${rev}`, `未知的修订 ${rev}`)));
    return;
  }
  const id = `${root}@${hash}`;
  const { trees } = useTrees.getState();
  if (!trees.some((t) => t.id === id)) {
    const title = tr(`${getRepo(root)?.name} at ${shortHash(hash)}`, `${getRepo(root)?.name} @ ${shortHash(hash)}`);
    trees.push({ id, root, hash, title, source: new FileTreeSource(hash), state: new TreeState({ expanded: [nodeId(root, '')] }) });
  }
  useTrees.setState({ trees: [...trees], active: id });
  activateToolWindow('files');
}

const project = { source: new FileTreeSource(null), state: new TreeState() };

let revealFile: ((f: FileId, focus: boolean) => Promise<void>) | null = null;

/** 供快捷键调用；窗口可能刚刚打开，等它挂载。 */
export async function selectOpenedFile(f: FileId) {
  useTrees.setState({ active: 'project' });
  if (!revealFile) await new Promise((r) => setTimeout(r, 50));
  await revealFile?.(f, true);
}

function closeTree(id: string) {
  useTrees.setState((s) => ({ trees: s.trees.filter((t) => t.id !== id), active: s.active === id ? 'project' : s.active }));
}

export function FilesView() {
  const { trees, active } = useTrees();
  const projectId = useProject((s) => s.project?.id);
  useEffect(() => () => useTreeTarget.setState({ target: null }), []);
  // 换项目后旧仓库的内容全部作废。
  const last = useRef(projectId);
  if (last.current !== projectId) {
    last.current = projectId;
    project.source.use.setState({ dirs: new Map() });
    project.state = new TreeState();
    queueMicrotask(() => useTrees.setState({ trees: [], active: 'project' }));
  }
  return (
    <div className="files-view">
      {trees.length > 0 && (
        <Tabs
          variant="tool"
          tabs={[{ id: 'project', title: tr('Project', '项目'), closable: false }, ...trees.map((t) => ({ id: t.id, title: t.title, closable: true }))]}
          active={active}
          onSelect={(id) => useTrees.setState({ active: id })}
          onClose={closeTree}
          label={tr('Repositories', '仓库')}
        />
      )}
      <div className="files-tree" hidden={active !== 'project'} data-files-tree>
        <ProjectTree key={projectId} active={active === 'project'} />
      </div>
      {trees.map((t) => (
        <div key={t.id} className="files-tree" hidden={active !== t.id}>
          <RevisionTreeView tree={t} active={active === t.id} />
        </div>
      ))}
    </div>
  );
}

/** 展开目录时载入内容。 */
function useLazyLoad(source: FileTreeSource, state: TreeState, roots: readonly FileNode[]) {
  useEffect(() => {
    const check = () => {
      const walk = (nodes: readonly FileNode[]) => {
        for (const n of nodes) {
          if (!isDirectory(n) || n.ignored || !state.isExpanded(n, false)) continue;
          if (!source.has(n.id)) void source.load(n.root, n.path);
          else walk(n.children ?? []);
        }
      };
      walk(roots);
    };
    check();
    return state.subscribe(check);
  }, [source, state, roots]);
}

/** 链接是叠在文件图标上的角标。 */
const SymlinkIcon = ({ name }: { name: string }) => (
  <span className="files-symlink">
    <Icon name={fileIcon(name)} />
    <Icon name="symlink" />
  </span>
);

const view = (n: FileNode, color?: string, right?: string): NodeView => {
  if (n.kind === 'loading') return { icon: <Spinner size={16} />, text: [{ text: tr('Loading…', '正在加载…'), gray: true }] };
  if (n.kind === 'error') return { icon: 'statusError', text: [{ text: n.name, color: 'var(--fg-error)' }] };
  const icon = n.kind === 'root' ? 'folder' : n.kind === 'directory' ? 'folder' : n.kind === 'submodule' ? 'submodule' : n.kind === 'symlink' ? <SymlinkIcon name={n.name} /> : fileIcon(n.name);
  return { icon, text: [{ text: n.name, main: true, bold: n.kind === 'root', color }, ...(right ? [{ text: `\u00a0\u00a0${right}`, gray: true }] : [])] };
};

const absolutePath = (n: FileNode) => (n.path ? joinPath(n.root, isWindows ? n.path.replace(/\//g, '\\') : n.path) : n.root);
const fileOf = (n: FileNode): FileId => ({ root: n.root, path: n.path });
const real = (n: FileNode) => n.kind !== 'loading' && n.kind !== 'error';
const canOpen = (n: FileNode) => n.kind === 'file' || n.kind === 'symlink';

function toTarget(nodes: readonly FileNode[]): FileTarget | null {
  const list = nodes.filter(real);
  if (!list.length) return null;
  return { files: list.map((n) => ({ ...fileOf(n), isDirectory: isDirectory(n) })), directory: list.some(isDirectory) };
}

function ProjectTree({ active }: { active: boolean }) {
  const repos = useProject((s) => s.repos);
  const snapshot = useChanges((s) => s.snapshot);
  const showIgnored = useSettings((s) => s.changes.showIgnored);
  const [follow, setFollow] = useUiState('files.alwaysSelectOpenedFile', true);
  const { source, state } = project;
  const dirs = source.use((s) => s.dirs);
  const tree = useRef<TreeHandle<FileNode>>(null);
  const ignored = snapshot?.ignored;
  const names = repos.map((r) => `${r.root}\u0000${r.name}`).join('\n');
  const roots = useMemo(() => buildTree(repos, dirs, showIgnored && ignored ? ignored : []), [names, dirs, ignored, showIgnored]);
  useLazyLoad(source, state, roots);

  // 只有一个仓库时直接展开。
  useEffect(() => {
    if (repos.length === 1 && !state.toJSON().collapsed?.includes(nodeId(repos[0].root, ''))) state.setExpanded([nodeId(repos[0].root, '')], true);
  }, [names]);

  // 文件集合可能变化时才重新读取目录；单纯的内容修改不必。
  const signature = useMemo(() => {
    const changed = snapshot?.changelists.flatMap((l) => l.changes.filter((c) => c.status !== 'modified').map((c) => `${c.status}${fileKey(c)}`)) ?? [];
    return [...repos.map((r) => r.head), ...changed, ...(snapshot?.unversioned.map(fileKey) ?? [])].join('\n');
  }, [snapshot, repos]);
  const lastSignature = useRef(signature);
  useEffect(() => {
    if (lastSignature.current === signature) return;
    lastSignature.current = signature;
    const t = setTimeout(() => void source.refresh(new Set(repos.map((r) => r.root)), (id) => state.isExpanded({ id }, false)), 200);
    return () => clearTimeout(t);
  }, [signature]);

  const statuses = useMemo(() => {
    const m = new Map<string, FileStatus>();
    for (const l of snapshot?.changelists ?? []) for (const c of l.changes) m.set(fileKey(c), c.status);
    for (const f of snapshot?.conflicts ?? []) m.set(fileKey(f), 'conflict');
    for (const f of snapshot?.unversioned ?? []) m.set(fileKey(f), 'unversioned');
    return m;
  }, [snapshot]);
  const nodeView = useCallback(
    (n: FileNode) => {
      const s = n.ignored ? 'ignored' : statuses.get(n.id);
      return view(n, s && statusColor(s), n.kind === 'root' ? (repos.find((r) => r.root === n.root)?.branch ?? undefined) : undefined);
    },
    [statuses, repos],
  );

  const [wanted, setWanted] = useState<{ id: string; focus: boolean } | null>(null);
  const reveal = useCallback(async (f: FileId, focus = false) => {
    await source.reveal(f, state);
    setWanted({ id: fileKey(f), focus });
  }, []);
  // 展开后的行在渲染之后才存在。
  useEffect(() => {
    if (wanted && tree.current?.selectNode(wanted.id, { focus: wanted.focus })) setWanted(null);
  }, [wanted, roots]);
  useEffect(() => {
    revealFile = reveal;
    return () => {
      revealFile = null;
    };
  }, []);
  const activeEditor = useLayout((s) => s.activeEditor);
  useEffect(() => {
    if (!follow || !active) return;
    const f = currentFile();
    if (f && !state.selected.has(fileKey(f))) void reveal(f);
  }, [activeEditor, follow, active]);

  const open = (n: FileNode) => services.openFile({ ref: { kind: 'worktree', ...fileOf(n) } });
  const menu = (nodes: FileNode[]): MenuEntry[] => {
    const target = toTarget(nodes);
    if (!target) return [];
    const [n] = nodes;
    const abs = absolutePath(n);
    const single = nodes.length === 1;
    const pair = twoFiles(target);
    const paths = (abs: boolean) => nodes.filter(real).map((x) => (abs ? absolutePath(x) : x.path)).join('\n');
    const guard = (p: Promise<unknown>) => void p.catch((e) => notifyError(tr('Operation Failed', '操作失败'), e));
    return [
      { text: tr('Open', '打开'), icon: 'edit', shortcut: 'F4', disabled: !nodes.some(canOpen), run: () => nodes.filter(canOpen).forEach(open) },
      { text: tr('Open in External Editor', '在外部编辑器中打开'), disabled: !single || !canOpen(n), run: () => services.editSource(fileOf(n)) },
      '-',
      { text: isMac ? tr('Reveal in Finder', '在访达中显示') : tr('Show in Explorer', '在资源管理器中显示'), disabled: !single, run: () => guard(rpc('app.revealInFileManager', { path: abs })) },
      { text: tr('Open in Terminal', '在终端中打开'), disabled: !single || !isDirectory(n), run: () => guard(rpc('app.openTerminal', { path: abs })) },
      '-',
      { text: tr('Copy Absolute Path', '复制绝对路径'), icon: 'copy', run: () => guard(services.copyToClipboard(paths(true))) },
      { text: tr('Copy Path From Repository Root', '复制相对仓库根的路径'), disabled: nodes.some((x) => !x.path), run: () => guard(services.copyToClipboard(paths(false))) },
      '-',
      pair && { text: tr('Compare Files', '比较文件'), icon: 'diff', shortcut: shortcutText('files.compareFiles'), run: () => guard(comparePair(pair)) },
      gitSubmenu(target),
    ];
  };
  const locate = () => {
    const f = currentFile();
    if (f) void reveal(f, true);
  };

  return (
    <>
      {active && (
        <ToolWindowActions>
          <IconButton icon="locate" text={tr('Select Opened File', '选择打开的文件')} shortcut={shortcutText('files.selectOpened')} disabled={!activeEditor} onClick={locate} />
          <IconButton icon="collapseAll" text={tr('Collapse All', '全部折叠')} onClick={() => tree.current?.collapseAll(repos.length === 1)} />
          <IconButton
            icon="viewOptions"
            text={tr('View Options', '视图选项')}
            onClick={(e) =>
              openMenuAt(e.currentTarget, () => [
                { text: tr('Always Select Opened File', '始终选择打开的文件'), checked: follow, run: () => setFollow(!follow) },
                { text: tr('Show Ignored Files', '显示忽略的文件'), checked: showIgnored, run: () => void patchSettings({ changes: { showIgnored: !showIgnored } }).catch((x) => notifyError(tr('Operation Failed', '操作失败'), x)) },
              ])
            }
          />
        </ToolWindowActions>
      )}
      <Tree<FileNode>
        roots={roots}
        state={state}
        view={nodeView}
        searchText={(n) => n.name}
        multi
        ariaLabel={tr('Files', '文件')}
        dataAttrs={{ 'data-tool-window-focus': active, 'data-context': 'filesTree' }}
        onActivate={(n) => {
          if (!canOpen(n)) return false;
          open(n);
          return true;
        }}
        onSelectionChange={(nodes) => useTreeTarget.setState({ target: toTarget(nodes) })}
        onKeyDown={(e, nodes) => {
          if (e.key !== 'F4') return;
          e.preventDefault();
          nodes.filter(canOpen).forEach(open);
        }}
        onContextMenu={({ x, y, node }) => {
          if (!node || !real(node)) return;
          const chosen = tree.current!.rows().map((r) => r.node).filter((n) => state.selected.has(n.id) && real(n));
          openMenuAt({ left: x, right: x, top: y, bottom: y }, () => menu(chosen.includes(node) ? chosen : [node]));
        }}
        handleRef={tree}
      />
    </>
  );
}

function RevisionTreeView({ tree: { root, hash, title, source, state }, active }: { tree: RevisionTree; active: boolean }) {
  const dirs = source.use((s) => s.dirs);
  const roots = useMemo(() => buildTree([{ root, name: title }], dirs, []), [dirs]);
  const nodeView = useCallback((n: FileNode) => view(n), []);
  useLazyLoad(source, state, roots);
  const openAt = (n: FileNode) => services.openFile({ ref: { kind: 'revision', ...fileOf(n), rev: hash } });
  const editSource = (n: FileNode) => services.openFile({ ref: { kind: 'worktree', ...fileOf(n) } });
  return (
    <Tree<FileNode>
      roots={roots}
      state={state}
      view={nodeView}
      searchText={(n) => n.name}
      multi={false}
      ariaLabel={title}
      dataAttrs={{ 'data-tool-window-focus': active }}
      onActivate={(n) => {
        if (!canOpen(n)) return false;
        openAt(n);
        return true;
      }}
      onKeyDown={(e, [n]) => {
        if (e.key !== 'F4' || !n || !canOpen(n)) return;
        e.preventDefault();
        editSource(n);
      }}
      onContextMenu={({ x, y, node: n }) => {
        if (!n || !real(n)) return;
        openMenuAt({ left: x, right: x, top: y, bottom: y }, [
          { text: tr('Show File at Revision', '显示修订处的文件'), disabled: !canOpen(n), run: () => openAt(n) },
          { text: tr('Edit Source', '编辑源文件'), icon: 'edit', shortcut: 'F4', disabled: !canOpen(n), run: () => editSource(n) },
          { text: tr('Compare with Local', '与本地比较'), icon: 'diff', disabled: !canOpen(n) && !isDirectory(n), run: () => (isDirectory(n) ? openDirectoryCompare(fileOf(n), hash, revText(hash)) : services.openDiff(requestOf([againstLocal(fileOf(n), hash, n.path, revText(hash))]))) },
          '-',
          { text: tr('Copy Path From Repository Root', '复制相对仓库根的路径'), icon: 'copy', disabled: !n.path, run: () => void services.copyToClipboard(n.path) },
        ]);
      }}
    />
  );
}
