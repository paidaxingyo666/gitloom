/** 工作区文件的可编辑文档：自动保存、跟随外部改动。切换标签不丢内容，因此状态放在组件之外。 */
import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import { on, rpc, toRpcError } from '@/api/client';
import type { ContentPayload, FileId } from '@/api/contract';
import { tr } from '@/i18n';
import { fileKey } from '@/state/changes';
import { notify, notifyError } from '@/state/notifications';
import { confirm } from '@/ui';
import { fileName } from './format';

export interface DocState {
  /** 磁盘上最近一次读到或写入的内容；null 为尚未载入。 */
  disk: ContentPayload | null;
  text: string;
  error: { code: string; message: string } | null;
  /** 有未保存的编辑时文件又被外部改动：新的磁盘内容。 */
  conflict: ContentPayload | null;
  /** 磁盘内容重新载入的次数，与 text 一起决定何时重算差异。 */
  loads: number;
}

const IDLE_SAVE = 15_000;

export const isDirty = (s: DocState) => !!s.disk && s.text !== s.disk.text;
export const isEditable = (p: ContentPayload) => p.exists && !p.binary && !p.tooLarge && !p.lossy && !p.submoduleCommit && !p.isSymlink;

export class FileDocument {
  readonly use: UseBoundStore<StoreApi<DocState>> = create<DocState>(() => ({ disk: null, text: '', error: null, conflict: null, loads: 0 }));
  private saving: Promise<boolean> | null = null;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private refresh: ReturnType<typeof setTimeout> | undefined;
  /** 自动保存失败过的文本；同样的内容不反复弹错误。 */
  private failed: string | null = null;
  private loading = 0;
  private off: () => void;

  constructor(readonly file: FileId) {
    void this.load();
    this.off = on('repo.changed', (e) => {
      if (e.root !== file.root || !e.kinds.some((k) => k === 'worktree' || k === 'head' || k === 'state')) return;
      clearTimeout(this.refresh);
      this.refresh = setTimeout(() => void this.load(), 100);
    });
  }

  get state() {
    return this.use.getState();
  }

  /** 读取磁盘；没有未保存的编辑时直接替换，否则交给用户决定。 */
  load = async () => {
    const id = ++this.loading;
    await this.saving;
    try {
      const next = await rpc('content.load', { ref: { kind: 'worktree', ...this.file } });
      if (id !== this.loading) return;
      const s = this.state;
      if (s.disk && !s.error && next.hash === s.disk.hash && next.exists === s.disk.exists) {
        if (s.conflict) this.use.setState({ conflict: null });
        return;
      }
      if (isDirty(s) && next.text !== s.text) this.use.setState({ conflict: next });
      else this.accept(next);
    } catch (e) {
      const err = toRpcError(e);
      if (id === this.loading && !isDirty(this.state)) this.use.setState({ error: { code: err.code, message: err.message } });
    }
  };

  private accept(p: ContentPayload) {
    this.failed = null;
    this.use.setState((s) => ({ disk: p, text: p.text, error: null, conflict: null, loads: s.loads + 1 }));
  }

  edit = (text: string) => {
    this.use.setState({ text });
    clearTimeout(this.idle);
    this.idle = setTimeout(() => void this.save(), IDLE_SAVE);
  };

  /** 采用磁盘内容，丢弃编辑。 */
  takeDisk = () => {
    const c = this.state.conflict;
    if (c) this.accept(c);
  };
  /** 保留编辑，覆盖磁盘内容。 */
  keepMemory = () => {
    const c = this.state.conflict;
    if (!c) return Promise.resolve(true);
    this.use.setState((s) => ({ disk: c, conflict: null, loads: s.loads + 1 }));
    return this.save(true);
  };

  /** 保存；没有改动时返回 true。manual 为用户主动保存，失败总会提示。 */
  save = async (manual = false): Promise<boolean> => {
    clearTimeout(this.idle);
    while (this.saving) await this.saving;
    const s = this.state;
    if (!isDirty(s)) return true;
    if (s.conflict || (!manual && this.failed === s.text)) return false;
    this.saving = this.write(s.text, s.disk!, manual).finally(() => (this.saving = null));
    return this.saving;
  };

  private async write(text: string, disk: ContentPayload, manual: boolean, encoding = disk.encoding): Promise<boolean> {
    // 原文件没有换行时统一用 LF。
    const eol = disk.eol === 'none' ? 'lf' : disk.eol;
    try {
      const { hash } = await rpc('content.save', { file: this.file, text, encoding, bom: disk.bom, eol, expectedHash: disk.exists ? disk.hash : null });
      this.failed = null;
      // 保存前发起的读取已经过期。
      this.loading++;
      this.use.setState((s) => ({ disk: { ...disk, exists: true, text, hash, encoding, eol }, loads: s.loads + 1 }));
      return true;
    } catch (e) {
      const err = toRpcError(e);
      this.failed = text;
      if (err.code === 'fileChanged') {
        setTimeout(() => void this.load());
        return false;
      }
      if (err.code === 'unencodable' && encoding.toLowerCase() !== 'utf-8') {
        if (!manual) {
          notify({
            type: 'warning',
            key: `save:${fileKey(this.file)}`,
            title: tr('Cannot Save File', '无法保存文件'),
            content: tr(`“${fileName(this.file.path)}” contains characters that cannot be encoded in ${encoding}`, `“${fileName(this.file.path)}” 含有无法用 ${encoding} 表示的字符`),
            actions: [{ text: tr('Convert to UTF-8', '转换为 UTF-8'), run: async () => void ((await this.saving), await this.write(this.state.text, this.state.disk!, true, 'UTF-8')) }],
          });
          return false;
        }
        const ok = await confirm({
          title: tr('Cannot Save File', '无法保存文件'),
          message: tr(`The text contains characters that cannot be encoded in ${encoding}. Save the file in UTF-8 instead?`, `文本含有无法用 ${encoding} 表示的字符。改用 UTF-8 保存？`),
          okText: tr('Convert to UTF-8', '转换为 UTF-8'),
          type: 'warning',
        });
        return !!ok && this.write(text, disk, manual, 'UTF-8');
      }
      notifyError(tr('Cannot Save File', '无法保存文件'), err);
      return false;
    }
  }

  dispose() {
    clearTimeout(this.idle);
    clearTimeout(this.refresh);
    this.off();
  }
}

const docs = new Map<string, FileDocument>();

/** 标签打开时取得文档；closeDocument 对应释放。 */
export function openDocument(file: FileId): FileDocument {
  const key = fileKey(file);
  let d = docs.get(key);
  if (!d) docs.set(key, (d = new FileDocument(file)));
  return d;
}

/** 标签关闭前调用：保存失败时询问是否放弃。返回 false 阻止关闭。 */
export async function closeDocument(file: FileId): Promise<boolean> {
  const key = fileKey(file);
  const d = docs.get(key);
  if (!d) return true;
  // 保存期间标签仍可输入，直到没有未保存的内容才释放。
  while (isDirty(d.state)) {
    if (await d.save(true)) continue;
    const drop = await confirm({
      title: tr('Unsaved Changes', '未保存的更改'),
      message: tr(`“${fileName(file.path)}” could not be saved. Close it and discard your edits?`, `“${fileName(file.path)}” 未能保存。关闭并放弃你的编辑？`),
      okText: tr('Discard Changes', '放弃更改'),
      type: 'warning',
      danger: true,
    });
    if (!drop) return false;
    break;
  }
  d.dispose();
  docs.delete(key);
  return true;
}

export function saveAllDocuments() {
  for (const d of docs.values()) void d.save();
}

export const documentText = (file: FileId): string | null => {
  const s = docs.get(fileKey(file))?.state;
  return s?.disk && isDirty(s) ? s.text : null;
};
