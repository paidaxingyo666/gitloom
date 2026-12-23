/** 打开单个冲突文件的合并窗口，并把结果交给后端标记为已解决。 */
import { rpc, toRpcError } from '@/api/client';
import type { ContentPayload, FileId, RootError, SideTitle } from '@/api/contract';
import { rootErrorMessage } from '@/api/errorMessage';
import { tr } from '@/i18n';
import { isWindows } from '@/platform';
import { fileKey, reloadChanges, useChanges } from '@/state/changes';
import { openDialog } from '@/state/dialogs';
import { currentProject } from '@/state/project';
import { runTask } from '@/state/tasks';
import { ActionLink, messageBox } from '@/ui';
import { synthesizeBase } from './base';
import { MergeDialog } from './MergeDialog';
import { saveMerged } from './save';
import { showSideDetails } from './SideDetailsDialog';
import { hasDetails, sideText } from './titles';

export type MergeOutcome = 'applied' | 'aborted' | 'gone';

/** 由调用方给出的来源说明；git 自身的状态看不出是在恢复贮藏。 */
export interface Labels {
  description: string;
  left: string;
  right: string;
}

export const nativePath = (p: string) => (isWindows ? p.replace(/\//g, '\\') : p);
const idOf = ({ root, path }: FileId): FileId => ({ root, path });

export class RootFailure extends Error {
  constructor(errors: readonly RootError[]) {
    super(errors.map(rootErrorMessage).join('\n'));
  }
}

/** 接受一侧；已在别处解决的文件不算失败。 */
export async function acceptSide(files: readonly FileId[], side: 'left' | 'right', reversed?: boolean): Promise<void> {
  const { errors } = await runTask(tr('Resolving Conflicts…', '正在解决冲突…'), (taskId) =>
    rpc('conflict.accept', { files: files.map(idOf), side: side === 'left' ? 'yours' : 'theirs', reversed, taskId }),
  );
  void reloadChanges();
  const real = errors.filter((e) => e.reason !== 'notConflicted');
  if (real.length) throw new RootFailure(real);
}

function SideHeader({ title, side, file }: { title: SideTitle; side: 'left' | 'right'; file: FileId }) {
  return (
    <>
      <span className="ellipsis">{sideText(title, side)}</span>
      {hasDetails(title) && <ActionLink onClick={() => showSideDetails(file, title, side)}>{tr('Show Details', '显示详情')}</ActionLink>}
    </>
  );
}

const opened = new Map<string, Promise<MergeOutcome>>();

/** 同一文件只开一个窗口，重复打开时等待已有的那个。 */
export function mergeConflict(file: FileId, reversed?: boolean, labels?: Labels): Promise<MergeOutcome> {
  const key = fileKey(file);
  let running = opened.get(key);
  if (!running) {
    running = run(file, reversed, labels).finally(() => opened.delete(key));
    opened.set(key, running);
  }
  return running;
}

async function run(file: FileId, reversed?: boolean, labels?: Labels): Promise<MergeOutcome> {
  const id = idOf(file);
  let t;
  try {
    t = await runTask(tr('Loading Revisions…', '正在载入版本…'), () => rpc('conflict.load', { file: id, reversed }), { cancellable: false });
  } catch (e) {
    const err = toRpcError(e);
    if (err.code === 'notConflicted') return void reloadChanges(), 'gone';
    if (err.canceled) return 'aborted';
    await failed(tr(`Error loading revisions to merge: ${err.message}`, `载入待合并的版本时出错：${err.message}`));
    return 'aborted';
  }
  const path = nativePath(file.path);
  const sides = [t.left, t.base, t.right];
  if (sides.some((s) => s.tooLarge) || t.current.tooLarge) {
    await messageBox({ title: tr('Cannot Show Merge Dialog', '无法显示合并对话框'), message: tr('The file is too big to be loaded', '文件过大，无法载入'), type: 'error' });
    return 'aborted';
  }
  if (sides.some((s) => s.isSymlink || s.submoduleCommit)) {
    await messageBox({
      title: tr('Cannot Show Merge Dialog', '无法显示合并对话框'),
      message: tr(`${path} is a symbolic link or a submodule and cannot be merged. Use Accept Yours or Accept Theirs instead.`, `${path} 是符号链接或子模块，无法合并。请改用“接受你的”或“接受他们的”。`),
      type: 'warning',
    });
    return 'aborted';
  }
  const binary = sides.some((s) => s.binary);
  const { left, right, current } = t;
  const bothAdded = !t.base.exists && left.exists && right.exists;
  const base = binary ? '' : bothAdded ? await synthesizeBase(left.text, right.text) : t.base.text;
  const result = await openDialog(MergeDialog, {
    title: tr(`Merge Revisions for ${path}`, `合并 ${path} 的修订`),
    fileName: file.path,
    titles: { left: labels?.left ?? <SideHeader title={t.leftTitle} side="left" file={id} />, center: tr('Result', '结果'), right: labels?.right ?? <SideHeader title={t.rightTitle} side="right" file={id} /> },
    content: binary ? { kind: 'binary', left, right } : { kind: 'text', left: left.text, base, right: right.text },
    onApply: (text) => resolve(id, text, current, [left, right]),
    onAccept: (side) => acceptSide([id], side, t.reversed),
    watchOutdated: (cb) => watchOutdated(id, cb),
    onRestore: current.exists && !current.binary ? () => restore(id, current) : undefined,
  });
  void reloadChanges();
  return result ?? 'aborted';
}

export const failed = (message: string) => messageBox({ title: tr('Error', '错误'), message, type: 'error' });

/** 编码、BOM 与换行符以工作区文件为准；文件已不在或只有一行时参考两侧。 */
function formatOf(current: ContentPayload, sides: readonly ContentPayload[]) {
  const src = current.exists && !current.binary ? current : (sides.find((s) => s.exists) ?? current);
  const eol = [src, ...sides].find((s) => s.exists && s.eol !== 'none')?.eol ?? 'lf';
  return { encoding: src.encoding || 'UTF-8', bom: src.bom, eol };
}

async function resolve(file: FileId, text: string, current: ContentPayload, sides: readonly ContentPayload[]): Promise<boolean> {
  const { eol, ...format } = formatOf(current, sides);
  const save = (f: typeof format, overwrite: boolean) => rpc('conflict.resolve', { file, text, eol, ...f, expectedHash: current.exists && !overwrite ? current.hash : undefined }).then(() => true);
  return (await saveMerged(format, save)) ?? false;
}

/** 变更列表里不再有该文件时，再向后端确认一次，避免把过期快照当成已解决。 */
function watchOutdated(file: FileId, cb: (outdated: boolean) => void): () => void {
  let alive = true;
  const key = fileKey(file);
  const project = currentProject().id;
  const off = useChanges.subscribe((s, prev) => {
    if (s.snapshot === prev.snapshot || !s.snapshot) return;
    if (s.snapshot.conflicts.some((c) => fileKey(c) === key)) return cb(false);
    rpc('conflict.list', { project, roots: [file.root] })
      .then((l) => alive && cb(!l.some((c) => fileKey(c) === key)))
      .catch(() => {});
  });
  return () => {
    alive = false;
    off();
  };
}

async function restore(file: FileId, was: ContentPayload) {
  const now = await rpc('content.load', { ref: { kind: 'worktree', ...file } });
  if (now.exists && now.hash === was.hash) return;
  await rpc('content.save', { file, text: was.text, encoding: was.encoding, bom: was.bom, eol: was.eol, expectedHash: now.exists ? now.hash : null });
}
