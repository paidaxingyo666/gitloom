/** “应用补丁”对话框；取消搁置复用它，补丁文本由搁置导出。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { rpc, toRpcError } from '@/api/client';
import type { ParsedPatchFile, ShelvedChange } from '@/api/contract';
import { readClipboard } from '@/app/editing';
import { displayPath, expandHome, isAbsolute, splitPath } from '@/app/paths';
import { pickDirectory, pickFile } from '@/app/pickers';
import { changelistsOn } from '@/features/commit/common';
import { tr } from '@/i18n';
import { isWindows } from '@/platform';
import type { DiffFile } from '@/services';
import { openDialog, useDialogs, type DialogProps } from '@/state/dialogs';
import { notify, notifyError } from '@/state/notifications';
import { currentProject, useProject } from '@/state/project';
import { getSettings, setUiState, useUiState } from '@/state/settings';
import { runTask } from '@/state/tasks';
import { Banner, Checkbox, Dialog, IconButton, Spinner, Splitter, TextField, Toolbar, type MenuEntry } from '@/ui';
import { ChangesTree, statusColor, useChangesTree, useSelectedItems, type ChangeItem, type ChangesGroup, type ChangesNode } from '@/ui/changes';
import type { TextFragment } from '@/ui/tree';
import { applyRows, confirmOverwrite, unshelveRows } from './applyPatch';
import { isMoved, isValid, pin, remap, resultOf, stripped, toRow, toShelfRow, type Env, type Row, type StripOp } from './applyRows';
import { ChangelistChooser, initialTarget, resolveTarget } from './ChangelistChooser';
import { defaultBase, filesText, locate, patchName, resolveAbs } from './logic';
import { menuAt } from './parts';
import { openDiffDialog } from './Preview';
import { removeApplied, setRemoveApplied, shelfName, showSaved, type ShelfSelection } from './shelfOps';
import { fileId, projectId, reloadShelves, useReveal } from './store';
import { removeAppliedText } from './UnshelveManyDialog';
import './shelf.css';

type Source = { kind: 'file'; path: string } | { kind: 'clipboard'; text: string } | { kind: 'shelf'; sel: ShelfSelection };

export const LAST_DIR = 'patch.lastApplyDir';
export const ON_THE_FLY = 'patch.detectOnTheFly';
const CONTEXT = 'patch.apply';
const rowOf = (i: ChangeItem) => i.data as Row;
const reload = () => tr('Refresh', '刷新');

function parseError(e: unknown, clipboard: boolean): string {
  const err = toRpcError(e);
  if (err.code === 'notAPatch') return clipboard ? tr('Clipboard content is not a patch', '剪贴板内容不是补丁') : tr('Content is not a patch', '内容不是补丁');
  if (err.code === 'patchSyntax' && err.details?.line) return tr(`Cannot read patch: ${err.message} (line ${err.details.line})`, `无法读取补丁：${err.message}（第 ${err.details.line} 行）`);
  if (err.code === 'notFound') return tr('Cannot find patch file', '找不到补丁文件');
  return tr(`Cannot read patch: ${err.message}`, `无法读取补丁：${err.message}`);
}

function ApplyDialog({ source, close }: DialogProps<void> & { source: Source }) {
  const shelf = source.kind === 'shelf' ? source.sel.list : null;
  const repos = useProject((s) => s.repos);
  const rootsKey = repos.map((r) => r.root).join('\u0000');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const env = useMemo((): Env => ({ roots: repos.map((r) => r.root), win: isWindows, fallback: defaultBase(repos.map((r) => r.root), currentProject().path) }), [rootsKey]);

  const [path, setPath] = useState(source.kind === 'file' ? source.path : '');
  const [text, setText] = useState(source.kind === 'clipboard' ? source.text : '');
  const [rows, setRows] = useState<Row[]>([]);
  const [included, setIncluded] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [target, setTarget] = useState(() => initialTarget());
  const [remove, setRemove] = useState(removeApplied);
  const [live, setLive] = useUiState(ON_THE_FLY, false);
  const [byDir, setByDir] = useUiState('patch.groupByDirectory', true);
  const lists = changelistsOn();
  const tree = useChangesTree();
  const run = useRef(0);
  const latest = useRef({ rows, text });
  latest.current = { rows, text };

  // ── 读取与解析 ──
  const load = useCallback(
    async (how: { path?: string; text?: string }, force = false) => {
      const seq = ++run.current;
      const stale = () => run.current !== seq;
      const project = projectId();
      setLoading(true);
      try {
        let next: Row[];
        let body: string;
        if (source.kind === 'shelf') {
          const list = source.sel.list;
          const base = defaultBase(list.changes.map((c) => c.root), currentProject().path);
          body = (await rpc('shelf.exportPatch', { project, id: list.id, basePath: base })).text;
          const parsed = await rpc('patch.parse', { project, text: body });
          const byPath = new Map<string, ShelvedChange>(list.changes.map((c) => [resolveAbs(c.root, c.oldPath ?? c.path), c]));
          next = parsed.map((f) => toShelfRow(f, base, byPath));
          const states = await rpc('patch.check', { project, text: body, files: next.map(checkArg) });
          next = next.map((r, i) => ({ ...r, state: states[i] }));
        } else {
          body = how.text ?? (await rpc('patch.readFile', { path: how.path! })).text;
          if (stale()) return;
          // 内容没变时保留用户已调整的映射。
          if (!force && body === latest.current.text && latest.current.rows.length) return setError('');
          next = (await rpc('patch.parse', { project, text: body })).map((f: ParsedPatchFile) => toRow(f, env));
        }
        if (stale()) return;
        const only = source.kind === 'shelf' && source.sel.files ? new Set(source.sel.files.map((c) => `${c.root}\u0000${c.path}`)) : null;
        setText(body);
        setRows(next);
        setIncluded(new Set(next.filter((r) => isValid(r) && (!only || (r.shelved && only.has(`${r.shelved.root}\u0000${r.shelved.path}`)))).map((r) => String(r.file.index))));
        setError('');
        if (source.kind !== 'shelf') setTarget(initialTarget(patchName(body, how.path)));
      } catch (e) {
        if (stale()) return;
        setRows([]);
        setText('');
        setIncluded(new Set());
        if (!toRpcError(e).canceled) setError(parseError(e, source.kind === 'clipboard'));
      } finally {
        if (!stale()) setLoading(false);
      }
    },
    [source, env],
  );

  const file = expandHome(path);
  const first = useRef(true);
  useEffect(() => {
    if (source.kind !== 'file') return void load(source.kind === 'clipboard' ? { text: source.text } : {}, true);
    if (!isAbsolute(file)) {
      run.current++;
      setRows([]);
      setText('');
      setLoading(false);
      return setError(file ? tr('Enter an absolute path', '请输入绝对路径') : '');
    }
    const t = setTimeout(() => void load({ path: file }), first.current ? 0 : 500);
    first.current = false;
    return () => clearTimeout(t);
  }, [file, source, load]);
  useEffect(() => () => void run.current++, []);

  const refresh = useCallback(
    async (force: boolean) => {
      if (source.kind === 'shelf') return force ? load({}, true) : undefined;
      if (source.kind === 'file') return isAbsolute(file) ? load({ path: file }, force) : undefined;
      const now = await readClipboard();
      if (now && (force || now !== latest.current.text)) {
        // 切换窗口时剪贴板里常是普通文字，此时保留已载入的补丁。
        if (!force && !looksLikePatch(now)) return;
        await load({ text: now }, force);
      } else if (!now && force) setError(tr('Clipboard content is not a patch', '剪贴板内容不是补丁'));
    },
    [source, file, load],
  );

  // 回到窗口时，补丁文件或剪贴板可能已被外部改动。
  useEffect(() => {
    if (source.kind === 'shelf' || (source.kind === 'clipboard' && !live)) return;
    const on = () => void refresh(false);
    window.addEventListener('focus', on);
    return () => window.removeEventListener('focus', on);
  }, [source, live, refresh]);

  // ── 更改映射 ──
  const change = async (picked: readonly Row[], fn: (r: Row) => Row) => {
    const seq = ++run.current;
    const map = new Map(picked.map((r) => [r.file.index, fn(r)]));
    const next = rows.map((r) => map.get(r.file.index) ?? r);
    setRows(next);
    setLoading(true);
    try {
      const changed = [...map.values()];
      const states = await rpc('patch.check', { project: projectId(), text, files: changed.map(checkArg) });
      if (run.current !== seq) return;
      const checked = new Map(changed.map((r, i) => [r.file.index, { ...r, state: states[i] }]));
      setRows(next.map((r) => checked.get(r.file.index) ?? r));
      setIncluded((old) => {
        const s = new Set(old);
        for (const r of checked.values())
          if (!isValid(r)) s.delete(String(r.file.index));
          else if (!isValid(rows.find((x) => x.file.index === r.file.index)!)) s.add(String(r.file.index));
        return s;
      });
    } catch (e) {
      if (run.current === seq) setError(toRpcError(e).message);
    } finally {
      if (run.current === seq) setLoading(false);
    }
  };

  const selected = useSelectedItems(tree);
  const picked = selected.map(rowOf);
  const strip = (op: StripOp) => void change(picked, (r) => remap(r, { ...r.mapping, strip: stripped(r, op) }, env));
  const canStrip = (op: StripOp) => picked.some((r) => r.pinned || stripped(r, op) !== r.mapping.strip);
  const mapBase = async () => {
    const dir = await pickDirectory({ title: tr('Select Directory Base', '选择基准目录'), defaultPath: picked[0]?.mapping.base ?? env.fallback });
    if (!dir) return;
    if (!locate(env.roots, dir, isWindows) && !env.roots.some((r) => locate([dir], r, isWindows))) return setError(tr('The directory is outside of the project repositories', '该目录不在项目的仓库中'));
    setError('');
    await change(picked, (r) => remap(r, { ...r.mapping, base: resolveAbs(dir, '') }, env));
  };
  const selectBase = async (r: Row) => {
    const p = await pickFile({ title: tr('Select File Base', '选择基准文件'), defaultPath: env.fallback, message: tr(`Select base for ${r.file.oldPath ?? r.file.newPath}`, `为 ${r.file.oldPath ?? r.file.newPath} 选择基准文件`) });
    if (!p) return;
    const f = locate(env.roots, p, isWindows);
    if (!f?.path) return setError(tr('The file is outside of the project repositories', '该文件不在项目的仓库中'));
    setError('');
    await change([r], (x) => pin(x, f, env));
  };
  const latestSelect = useRef(selectBase);
  latestSelect.current = selectBase;

  const pathMenu = (): MenuEntry[] => [
    { text: tr('Map Base Directory…', '映射基准目录…'), disabled: !picked.length, run: mapBase },
    { text: tr('Remove Leading Directory', '移除前导目录'), disabled: !canStrip('up'), run: () => strip('up') },
    { text: tr('Remove All Leading Directories', '移除所有前导目录'), disabled: !canStrip('all'), run: () => strip('all') },
    { text: tr('Restore Leading Directory', '恢复前导目录'), disabled: !canStrip('down'), run: () => strip('down') },
    { text: tr('Restore All Leading Directories', '恢复所有前导目录'), disabled: !canStrip('reset'), run: () => strip('reset') },
  ];

  // ── 树 ──
  const { items, groups } = useMemo(() => {
    const items: ChangeItem[] = [];
    const missing: ChangeItem[] = [];
    for (const r of rows) {
      const at = resultOf(r, env);
      const ok = isValid(r);
      const old = ok && at && r.target && at.path !== r.target.path ? { oldPath: r.target.path } : null;
      (ok ? items : missing).push({ root: at?.root ?? env.roots[0] ?? '', path: at?.path ?? (r.file.oldPath ?? r.file.newPath)!, status: r.file.status, ...old, key: String(r.file.index), data: r });
    }
    const groups: ChangesGroup[] = missing.length ? [{ id: 'missing', kind: 'custom', title: tr('Missing base', '缺少基准'), items: missing, checkable: false }] : [];
    return { items, groups };
  }, [rows, env]);

  const decorate = useCallback(
    (i: ChangeItem): TextFragment[] => {
      const r = rowOf(i);
      const out: TextFragment[] = [];
      if (r.mapping.strip) out.push({ text: tr(` stripped ${r.mapping.strip}`, ` 已移除 ${r.mapping.strip} 层目录`), gray: true, italic: true });
      if (isValid(r) && isMoved(r)) {
        const was = r.file.oldPath ?? r.file.newPath ?? '';
        out.push({
          text: `  ${tr('New base detected', '检测到新基准')}`,
          gray: true,
          tooltip: tr(`was: ${was} (base dir: ${displayPath(r.initial.base ?? '')})\nnow: ${r.target!.path} (base dir: ${displayPath(r.mapping.base ?? '')})`, `原先：${was}（基准目录：${displayPath(r.initial.base ?? '')}）\n现在：${r.target!.path}（基准目录：${displayPath(r.mapping.base ?? '')}）`),
        });
      }
      if (r.state === 'alreadyApplied') out.push({ text: `  ${tr('already applied', '已应用')}`, gray: true });
      if (r.state === 'conflict') out.push({ text: `  ${r.file.status === 'added' ? tr('file already exists', '文件已存在') : tr('conflicts with local version', '与本地版本冲突')}`, color: 'var(--fg-warning)' });
      return out;
    },
    [],
  );
  const rowActions = useCallback((n: ChangesNode) => {
    const r = n.item && rowOf(n.item);
    return r && !isValid(r) && r.file.status !== 'added' ? [{ id: 'base', title: tr('Select missing base', '选择缺少的基准'), text: tr('Select missing base', '选择缺少的基准'), always: true, onClick: () => void latestSelect.current(r) }] : undefined;
  }, []);

  const showDiff = async (from: readonly Row[]) => {
    if (!from.length) return;
    try {
      const files = await runTask(tr('Loading Diff…', '正在加载差异…'), () =>
        Promise.all(
          from.slice(0, 50).map(async (r): Promise<DiffFile> => {
            const p = await rpc('patch.preview', { project: projectId(), text, files: [checkArg(r)] });
            const at = resultOf(r, env) ?? { root: env.roots[0], path: (r.file.oldPath ?? r.file.newPath)! };
            const side = (t: string | null, title: string) => ({ ref: t === null ? ({ kind: 'empty' } as const) : ({ kind: 'text', text: t, name: at.path } as const), title });
            return { ...at, status: r.file.status, left: side(p.local, isValid(r) ? tr('Before patch', '应用补丁前') : tr('Before patch (fragments)', '应用补丁前（片段）')), right: side(p.patched, tr('After patch', '应用补丁后')) };
          }),
        ),
      );
      await openDiffDialog({ key: 'patch.preview', title: tr('Result of Patch Apply', '应用补丁的结果'), files, index: 0, place: 'default' });
    } catch (e) {
      const err = toRpcError(e);
      if (!err.canceled) setError(err.message);
    }
  };

  // ── 执行 ──
  const chosen = rows.filter((r) => included.has(String(r.file.index)) && isValid(r));
  const noName = lists && !target.name.trim();
  const ok = async () => {
    if (busy || loading || !chosen.length || noName) return;
    setBusy(true);
    const project = projectId();
    try {
      const moved = shelf ? chosen.filter((r) => !r.shelved || isMoved(r)) : chosen;
      const overwrite = await confirmOverwrite(moved);
      if (!overwrite) return setBusy(false);
      const changelist = lists ? await resolveTarget(target) : undefined;
      if (shelf) setRemoveApplied(remove);
      else if (source.kind === 'file') setUiState(LAST_DIR, splitPath(file).parent);
      close();
      const request = { project, text, rows: moved, overwrite, changelist };
      if (shelf) await unshelveRows(shelf, request, chosen.filter((r) => !moved.includes(r)).map((r) => fileId(r.shelved!)), remove);
      else await applyRows(request);
    } catch (e) {
      setBusy(false);
      setError(toRpcError(e).message);
    }
  };

  const importToShelf = async () => {
    if (busy || !included.size) return;
    setBusy(true);
    try {
      const files = included.size === rows.length ? undefined : rows.filter((r) => included.has(String(r.file.index))).map((r) => r.file.index);
      const r = await runTask(tr('Import Patches', '导入补丁'), (taskId) => rpc('shelf.import', { project: projectId(), paths: [file], files, description: patchName(text, file) || undefined, taskId }));
      if (r.errors.length) throw new Error(r.errors[0].message);
      setUiState(LAST_DIR, splitPath(file).parent);
      await reloadShelves();
      useReveal.setState({ target: { kind: 'shelf', id: r.ids[0] } });
      close();
      showSaved('shelf');
    } catch (e) {
      setBusy(false);
      const err = toRpcError(e);
      if (!err.canceled) setError(err.message);
    }
  };

  const browse = async () => {
    const p = await pickFile({ title: tr('Select Patch File', '选择补丁文件'), defaultPath: file || undefined, filters: PATCH_FILTER() });
    if (p) setPath(p);
  };

  const legend = (['modified', 'added', 'deleted'] as const).map((s) => (
    <span key={s} style={{ color: statusColor(s) }}>
      {{ modified: tr('Modified', '已修改'), added: tr('Added', '已添加'), deleted: tr('Deleted', '已删除') }[s]}
    </span>
  ));

  const top = (
    <div className="shelf-main">
      <Toolbar
        label={tr('Patch toolbar', '补丁工具栏')}
        items={[
          { icon: 'diff', text: tr('Show Diff', '显示差异'), disabled: !picked.length, run: () => showDiff(picked) },
          { icon: 'folders', text: tr('Change Directory Paths', '更改目录路径'), disabled: !picked.length, menu: pathMenu },
          { icon: 'refresh', text: reload(), run: () => refresh(true) },
          '-',
          { icon: 'viewOptions', text: tr('Group By', '分组依据'), menu: () => [{ text: tr('Directory', '目录'), checked: byDir, run: () => setByDir(!byDir) }] },
          { icon: 'expandAll', text: tr('Expand All', '全部展开'), run: () => tree.tree?.expandAll() },
          { icon: 'collapseAll', text: tr('Collapse All', '全部折叠'), run: () => tree.tree?.collapseAll() },
          loading && { key: 'loading', render: <Spinner size={16} /> },
        ]}
      />
      {error && (
        <div style={{ padding: '0 12px 6px' }}>
          <Banner type="error" inline>{error}</Banner>
        </div>
      )}
      <div className="shelf-tree">
        <ChangesTree
          controller={tree}
          items={items}
          groups={groups}
          grouping={{ directory: byDir, repository: true }}
          inclusion={{ included }}
          onInclusionChange={(s) => setIncluded(new Set(s))}
          decorate={decorate}
          rowActions={rowActions}
          onOpen={(i) => void showDiff([rowOf(i)])}
          onContextMenu={(e) => e.node && menuAt(e, [{ text: tr('Show Diff', '显示差异'), icon: 'diff', disabled: !picked.length, run: () => showDiff(tree.selectedItems().map(rowOf)) }, '-', ...pathMenu()])}
          autoFocus={source.kind !== 'file'}
          empty={loading ? tr('Loading…', '正在加载…') : tr('No changes', '没有更改')}
          ariaLabel={tr('Patch files', '补丁中的文件')}
        />
      </div>
      <div className="shelf-legend">
        {legend}
        {groups.length > 0 && <span style={{ color: 'var(--fg-error)' }}>{tr('missing base', '缺少基准')}</span>}
        <span className="shelf-count">{rows.length ? `${chosen.length} / ${filesText(rows.length)}` : ''}</span>
      </div>
    </div>
  );

  const title = shelf ? tr('Unshelve Changes', '取消搁置更改') : tr('Apply Patch', '应用补丁');
  return (
    <Dialog
      title={title}
      sizeKey={shelf ? 'shelf.unshelve' : 'patch.apply'}
      width={760}
      height={640}
      minWidth={460}
      minHeight={420}
      noPadding
      busy={busy}
      context={CONTEXT}
      okText={title}
      okDisabled={!chosen.length || busy || loading || noName}
      onOk={() => void ok()}
      extraButtons={source.kind === 'file' ? [{ text: tr('Import to Shelf', '导入到搁置'), disabled: !included.size || busy || loading, run: () => void importToShelf() }] : undefined}
      footerLeft={
        shelf ? (
          <Checkbox checked={remove} onChange={setRemove}>{removeAppliedText()}</Checkbox>
        ) : source.kind === 'clipboard' ? (
          <Checkbox checked={live} onChange={setLive}>{tr('Analyze and apply patch from clipboard on the fly', '即时分析并应用剪贴板中的补丁')}</Checkbox>
        ) : undefined
      }
    >
      <div className="shelf-dialog">
        {source.kind === 'file' && (
          <div className="shelf-file-row">
            <label>{tr('Patch file name:', '补丁文件名：')}</label>
            <TextField value={path} onChange={setPath} autoFocus aria-label={tr('Patch file name:', '补丁文件名：')} suffix={<IconButton icon="inlineBrowse" size="inline" text={tr('Browse…', '浏览…')} onClick={() => void browse()} />} />
          </div>
        )}
        {shelf && <div className="shelf-file-row ellipsis">{shelfName(shelf)}</div>}
        {lists ? (
          <Splitter
            direction="vertical"
            defaultSize={0.7}
            minFirst={150}
            minSecond={120}
            storageKey="patch.apply.split"
            first={top}
            second={
              <div className="shelf-dialog-section" style={{ overflow: 'auto' }}>
                <ChangelistChooser value={target} onChange={setTarget} />
              </div>
            }
          />
        ) : (
          top
        )}
      </div>
    </Dialog>
  );
}

const checkArg = (r: Row) => ({ index: r.file.index, target: r.target, strip: r.mapping.strip });
export const PATCH_FILTER = () => [{ name: tr('Patch files', '补丁文件'), extensions: ['patch', 'diff'] }];
const looksLikePatch = (s: string) => /^(diff --git |--- |Index: |\*\*\* |@@ )/m.test(s);

export function openUnshelveDialog(sel: ShelfSelection) {
  return openDialog(ApplyDialog, { source: { kind: 'shelf', sel } });
}

export async function openApplyPatch(from: 'file' | 'clipboard', o: { path?: string } = {}): Promise<void> {
  const project = projectId();
  if (from === 'file') {
    const path = o.path ?? (await pickFile({ title: tr('Select Patch File', '选择补丁文件'), defaultPath: getSettings().ui[LAST_DIR] as string | undefined, message: tr('Absolute path of the patch file:', '补丁文件的绝对路径：'), filters: PATCH_FILTER() }));
    if (path) await openDialog(ApplyDialog, { source: { kind: 'file', path } });
    return;
  }
  const text = await readClipboard();
  const bad = () => notify({ type: 'warning', title: tr('Apply patch', '应用补丁'), content: tr('Clipboard content is not a patch', '剪贴板内容不是补丁') });
  if (!text.trim()) return void bad();
  try {
    await rpc('patch.parse', { project, text });
  } catch (e) {
    return void (toRpcError(e).code === 'notAPatch' ? bad() : notifyError(tr('Apply patch', '应用补丁'), e));
  }
  lastSeen = text;
  await openDialog(ApplyDialog, { source: { kind: 'clipboard', text } });
}

let lastSeen = '';
/** 开启“即时分析”后，每次回到窗口检查剪贴板；同一内容只提示一次。 */
export function watchClipboard() {
  window.addEventListener('focus', async () => {
    const project = useProject.getState().project?.id;
    if (!project || !getSettings().ui[ON_THE_FLY] || useDialogs.getState().stack.length) return;
    const text = await readClipboard();
    if (!text || text === lastSeen || !looksLikePatch(text)) return;
    lastSeen = text;
    try {
      await rpc('patch.parse', { project, text });
    } catch {
      return;
    }
    if (useProject.getState().project?.id === project && !useDialogs.getState().stack.length) await openDialog(ApplyDialog, { source: { kind: 'clipboard', text } });
  });
}
