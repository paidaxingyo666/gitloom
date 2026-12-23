/** 创建补丁：对话框 “Patch File Settings”、保存与复制到剪贴板。 */
import { useEffect, useState } from 'react';
import { rpc, toRpcError } from '@/api/client';
import type { PatchSource, Root, ShelvedChange, ShelvedList } from '@/api/contract';
import { displayPath, expandHome, isAbsolute, joinPath, splitPath } from '@/app/paths';
import { pickDirectory, saveFile } from '@/app/pickers';
import { tr } from '@/i18n';
import { isMac, isWindows } from '@/platform';
import { services } from '@/services';
import { openDialog, type DialogProps } from '@/state/dialogs';
import { notify, notifyError } from '@/state/notifications';
import { currentProject } from '@/state/project';
import { getSettings, setUiState } from '@/state/settings';
import { runTask } from '@/state/tasks';
import { Banner, Checkbox, ComboBox, Dialog, IconButton, Radio, TextField, confirm } from '@/ui';
import { defaultBase, extensionOf, relativeTo, resolveAbs, suggestFileName } from './logic';
import { fileId, projectId } from './store';
import './shelf.css';

export type PatchFrom = PatchSource | { kind: 'shelf'; list: ShelvedList; files?: ShelvedChange[] };

const DIR = 'patch.lastDir';
const EXT = 'patch.extension';
const TO_CLIPBOARD = 'patch.toClipboard';
const MAX_PATH = 255;
const ENCODINGS = ['UTF-8', 'UTF-16LE', 'UTF-16BE', 'GBK', 'GB18030', 'Big5', 'Shift_JIS', 'EUC-JP', 'EUC-KR', 'windows-1251', 'windows-1252'];

const ui = <T,>(key: string) => getSettings().ui[key] as T | undefined;

function rootsOf(s: PatchFrom): Root[] {
  if (s.kind === 'local') return s.items.map((i) => i.root);
  if (s.kind === 'commits') return s.commits.map((c) => c.root);
  if (s.kind === 'shelf') return (s.files ?? s.list.changes).map((c) => c.root);
  return [s.root];
}

/** 基准目录须包含的绝对路径；提交的文件事先未知，只按仓库根检查。 */
function pathsOf(s: PatchFrom): string[] {
  const abs = (f: { root: Root; path: string; oldPath?: string }) => [resolveAbs(f.root, f.path), ...(f.oldPath ? [resolveAbs(f.root, f.oldPath)] : [])];
  if (s.kind === 'local') return s.items.flatMap(abs);
  if (s.kind === 'shelf') return (s.files ?? s.list.changes).flatMap(abs);
  if (s.kind === 'commitFiles') return s.paths.map((p) => resolveAbs(s.root, p));
  return [...new Set(rootsOf(s))];
}

/** 后端没有单独的“是否存在”命令：读得到，或因为是目录等原因读不了，都说明存在。 */
async function exists(path: string): Promise<boolean> {
  try {
    await rpc('patch.readFile', { path });
    return true;
  } catch (e) {
    return toRpcError(e).code !== 'notFound';
  }
}

async function build(s: PatchFrom, o: { basePath?: string; reverse?: boolean } = {}): Promise<string> {
  const project = projectId();
  return runTask(tr('Creating Patch…', '正在创建补丁…'), async () => {
    if (s.kind === 'shelf') return (await rpc('shelf.exportPatch', { project, id: s.list.id, files: s.files?.map(fileId), basePath: o.basePath })).text;
    return (await rpc('patch.create', { project, source: s, ...o })).text;
  });
}

const copied = () => notify({ content: tr('Patch copied to clipboard', '补丁已复制到剪贴板') });

function CreatePatchDialog({ source, file, close }: DialogProps<string | null> & { source: PatchFrom; file: string }) {
  const suggested = defaultBase(rootsOf(source), currentProject().path);
  const [path, setPath] = useState(file);
  const [clipboard, setClipboard] = useState(ui<boolean>(TO_CLIPBOARD) ?? false);
  const [base, setBase] = useState(suggested);
  const [reverse, setReverse] = useState(false);
  const [encoding, setEncoding] = useState('UTF-8');
  const [found, setFound] = useState<{ path: string; file: boolean } | null>(null);
  const [baseMissing, setBaseMissing] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const target = expandHome(path);
  const baseDir = expandHome(base);
  useEffect(() => {
    let stale = false;
    const t = setTimeout(async () => {
      const [f, d] = await Promise.all([target && isAbsolute(target) ? exists(target) : false, baseDir && isAbsolute(baseDir) ? exists(baseDir) : true]);
      if (stale) return;
      setFound({ path: target, file: f });
      setBaseMissing(d ? null : baseDir);
    }, 250);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [target, baseDir]);

  const pathError = clipboard
    ? undefined
    : !target.trim() || !splitPath(target).name
      ? tr('File name cannot be empty', '文件名不能为空')
      : !isAbsolute(target)
        ? tr('Enter an absolute path', '请输入绝对路径')
        : target.length > MAX_PATH
          ? tr('File path should not be too long.', '文件路径过长。')
          : undefined;
  const already = !clipboard && !pathError && found?.path === target && found.file;
  const outside = !!baseDir && pathsOf(source).some((p) => relativeTo(baseDir, p, isWindows) === null);
  const baseError = !baseDir.trim()
    ? tr('Base path cannot be empty!', '基准路径不能为空！')
    : !isAbsolute(baseDir) || baseMissing === baseDir
      ? tr("Base dir doesn't exist", '基准目录不存在')
      : outside
        ? tr(`Base path doesn't contain all selected changes (use ${displayPath(suggested)})`, `基准路径未包含所有所选更改（请使用 ${displayPath(suggested)}）`)
        : undefined;
  const problem = pathError ?? baseError;

  const ok = async () => {
    if (busy || problem) return;
    setError('');
    if (!clipboard && (await exists(target))) {
      const { parent, name } = splitPath(target);
      const yes = await confirm({
        title: tr('Save Patch File', '保存补丁文件'),
        message: tr(`File ${name} (${displayPath(parent)}) already exists.\nDo you want to overwrite it?`, `文件 ${name}（${displayPath(parent)}）已存在。\n要覆盖它吗？`),
        okText: tr('Overwrite', '覆盖'),
        type: 'warning',
      });
      if (!yes) return;
    }
    setBusy(true);
    try {
      const text = await build(source, { basePath: baseDir, reverse: reverse || undefined });
      if (clipboard) await services.copyToClipboard(text);
      else await rpc('patch.save', { path: target, text, encoding });
      setUiState(TO_CLIPBOARD, clipboard);
      if (!clipboard) {
        setUiState(DIR, splitPath(target).parent);
        const ext = extensionOf(target);
        if (ext) setUiState(EXT, ext);
      }
      close(clipboard ? null : target);
    } catch (e) {
      const err = toRpcError(e);
      setBusy(false);
      if (err.canceled) return;
      setError(
        err.code === 'unencodable'
          ? tr(`Some characters of the patch cannot be represented in ${encoding}`, `补丁中的部分字符无法用 ${encoding} 表示`)
          : err.code === 'staleSelection'
            ? tr('The files were changed in the meantime. Please try again.', '文件在此期间被修改，请重试。')
            : tr(`Error creating patch: ${err.message}`, `创建补丁时出错：${err.message}`),
      );
    }
  };

  const browse = async () => {
    const p = await saveFile({ title: tr('Save Patch to', '补丁保存到'), defaultPath: target, filters: [{ name: tr('Patch files', '补丁文件'), extensions: ['patch', 'diff'] }] });
    if (p) setPath(p);
  };
  const browseBase = async () => {
    const p = await pickDirectory({ title: tr('Select Base Directory', '选择基准目录'), defaultPath: baseDir });
    if (p) setBase(p);
  };

  return (
    <Dialog title={tr('Patch File Settings', '补丁文件设置')} sizeKey="patch.create" width={600} busy={busy} okDisabled={!!problem || busy} okTooltip={problem} onOk={() => void ok()}>
      <div className="shelf-form">
        {error && (
          <div className="shelf-wide">
            <Banner type="error" inline>{error}</Banner>
          </div>
        )}
        <Radio name="patch-to" checked={!clipboard} onSelect={() => setClipboard(false)}>{tr('To file:', '到文件：')}</Radio>
        <TextField
          value={path}
          onChange={setPath}
          disabled={clipboard}
          error={pathError}
          warning={already ? tr('File with this name already exists', '已存在同名文件') : undefined}
          autoFocus
          selectOnFocus
          aria-label={tr('To file:', '到文件：')}
          suffix={<IconButton icon="inlineBrowse" size="inline" text={tr('Browse…', '浏览…')} disabled={clipboard} onClick={() => void browse()} />}
        />
        <Radio name="patch-to" checked={clipboard} onSelect={() => setClipboard(true)}>{tr('To clipboard', '到剪贴板')}</Radio>
        <span />
        <span>{tr('Base path:', '基准路径：')}</span>
        <TextField
          value={base}
          onChange={setBase}
          error={baseError}
          aria-label={tr('Base path:', '基准路径：')}
          suffix={<IconButton icon="inlineBrowse" size="inline" text={tr('Browse…', '浏览…')} onClick={() => void browseBase()} />}
        />
        <span>{tr('Encoding:', '编码：')}</span>
        <ComboBox value={encoding} onChange={setEncoding} options={ENCODINGS} disabled={clipboard} width={180} />
        {source.kind !== 'shelf' && (
          <div className="shelf-indent">
            <Checkbox checked={reverse} onChange={setReverse}>{tr('Reverse patch', '反向补丁')}</Checkbox>
          </div>
        )}
      </div>
    </Dialog>
  );
}

/** 目录取上次使用的；重名时加序号，免得默认值就要覆盖。 */
async function initialFile(name: string): Promise<string> {
  const project = currentProject().path;
  const last = ui<string>(DIR);
  const dir = last && (await exists(last)) ? last : project;
  const file = suggestFileName(name.split('\n')[0], ui<string>(EXT) ?? 'patch');
  const dot = file.lastIndexOf('.');
  for (let i = 0; i < 100; i++) {
    const p = joinPath(dir, i ? `${file.slice(0, dot)}_${i}${file.slice(dot)}` : file);
    if (!(await exists(p))) return p;
  }
  return joinPath(dir, file);
}

export async function createPatchFrom(source: PatchFrom, suggestedName: string, o: { toClipboard?: boolean } = {}): Promise<void> {
  const title = tr('Create Patch', '创建补丁');
  if (!rootsOf(source).length) return;
  if (o.toClipboard) {
    try {
      await services.copyToClipboard(await build(source));
      copied();
    } catch (e) {
      notifyError(tr('Failed to copy the patch', '复制补丁失败'), e);
    }
    return;
  }
  const file = await initialFile(suggestedName);
  const saved = await openDialog(CreatePatchDialog, { source, file });
  if (saved === undefined) return;
  if (saved === null) return void copied();
  const shown = displayPath(saved);
  const reveal = await confirm({
    title,
    message: tr(`Successfully created patch ${shown}`, `已成功创建补丁 ${shown}`),
    okText: isMac ? tr('Reveal in Finder', '在访达中显示') : isWindows ? tr('Show in Explorer', '在资源管理器中显示') : tr('Show in File Manager', '在文件管理器中显示'),
    cancelText: tr('Close', '关闭'),
    type: 'success',
    doNotAsk: { key: 'patch.reveal', text: tr('Do not ask again', '不再询问') },
  });
  if (reveal)
    try {
      await rpc('app.revealInFileManager', { path: saved });
    } catch (e) {
      notifyError(title, e);
    }
}

