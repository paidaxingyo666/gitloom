/**
 * 一个差异文件的内容：载入、监听外部变化、编辑与写回。
 * 过期的载入结果一律丢弃；写回带内容哈希，磁盘已被别人改动时不覆盖，交给用户选择。
 */
import { createStore, type StoreApi } from 'zustand/vanilla';
import { on, rpc, toRpcError, type RpcError } from '@/api/client';
import type { ChangeHunk, ContentPayload, ContentRef, MergeTexts, RepoChangeKind, SideTitle } from '@/api/contract';
import { tr } from '@/i18n';
import { type DiffFile, services } from '@/services';
import { beforeLeave } from '@/state/leave';
import { notify, notifyError, removeNotification } from '@/state/notifications';
import { useProject } from '@/state/project';
import { confirm } from '@/ui';
import { type Side } from './model';

export interface Content {
  payload: ContentPayload;
  /** 当前文本，含尚未写回的编辑。 */
  text: string;
  /** 与磁盘一致的文本。 */
  saved: string;
}

export interface Hunks {
  hunks: ChangeHunk[];
  workHash: string;
}

/** 三栏比较的内容：冲突文件的两侧与基础，或 HEAD、暂存区与本地。 */
export interface Triple {
  path: string;
  left: ContentPayload;
  base: ContentPayload;
  right: ContentPayload;
  titles: Record<'left' | 'base' | 'right', string>;
}

export interface DocState {
  phase: 'loading' | 'ready' | 'error';
  error?: RpcError;
  left?: Content;
  right?: Content;
  merge?: Triple;
  hunks?: Hunks;
  /** 有未保存的编辑时磁盘内容又变了：磁盘上的新内容。 */
  external?: { side: Side; payload: ContentPayload };
}

const SAVE_DELAY = 300;

export const isLive = (r: ContentRef) => r.kind === 'worktree' || r.kind === 'index';
const isHead = (r: ContentRef) => r.kind === 'revision' && r.rev === 'HEAD';

/** 哪些仓库变化可能影响这份内容。修订固定，永不变化。 */
const affects = (r: ContentRef, k: RepoChangeKind) =>
  (r.kind === 'worktree' && (k === 'worktree' || k === 'head')) || (r.kind === 'index' && (k === 'index' || k === 'head' || k === 'worktree')) || (isHead(r) && k === 'head');

export const fileId = (f: DiffFile) => ({ root: f.root, path: f.path });
export const isConflictDiff = (f: DiffFile) => f.status === 'conflict' && f.right.ref.kind === 'worktree';

/** 冲突一侧的标题：来源分支或提交，取不到时用通用名。 */
const conflictTitle = (t: SideTitle, fallback: string) => t.branch || t.hash?.slice(0, 8) || fallback;

const conflictTriple = (m: MergeTexts): Triple => ({
  ...m,
  titles: { left: conflictTitle(m.leftTitle, tr('Your version', '你的版本')), base: tr('Base version', '基础版本'), right: conflictTitle(m.rightTitle, tr('Changes from server', '服务器上的更改')) },
});

/** 内容来源相同则可复用已载入的文档。 */
export const docKey = (f: DiffFile) => JSON.stringify([f.root, f.path, f.status === 'conflict', f.left.ref, f.right.ref, f.middle?.ref, f.local?.changelistId]);

/** 正在显示的文档。 */
const shown = new Set<DiffDoc>();
/** 界面已经离开、编辑还没能写回的文档：保留到写回或用户决定放弃，重新打开同一内容时继续使用。 */
const retired = new Set<DiffDoc>();

/** owner 为所在的标签或窗口，关闭它时据此找出要询问的文档。 */
export function openDoc(file: DiffFile, owner?: string): DiffDoc {
  const key = docKey(file);
  const old = [...retired].find((d) => d.key === key);
  const doc = old ?? new DiffDoc(file);
  doc.owner = owner;
  old?.revive();
  return doc;
}

/** 写回未保存的编辑，写不回去的逐个询问；owner 省略时处理全部。返回 false 表示用户要留下。 */
export async function settleDocs(owner?: string): Promise<boolean> {
  const docs = owner === undefined ? [...shown, ...retired] : [...shown].filter((d) => d.owner === owner);
  for (const d of docs) if (!(await d.settle())) return false;
  return true;
}
beforeLeave(() => settleDocs());

export class DiffDoc {
  readonly store: StoreApi<DocState> = createStore<DocState>(() => ({ phase: 'loading' }));
  readonly key: string;
  private seq = 0;
  /** 每次编辑或写回后递增，使在此之前发起的载入失效。 */
  private touched = 0;
  private timers: Partial<Record<Side, ReturnType<typeof setTimeout>>> = {};
  private saving: Promise<void> = Promise.resolve();
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;
  private offs: (() => void)[] = [];
  private disposed = false;
  owner: string | undefined;

  constructor(readonly file: DiffFile) {
    this.key = docKey(file);
    this.watch();
    void this.load();
  }

  private watch() {
    shown.add(this);
    const { file } = this;
    const refs = [file.left.ref, file.right.ref, ...(file.middle ? [file.middle.ref] : [])];
    if (refs.some((r) => isLive(r) || isHead(r))) {
      this.offs.push(
        on('repo.changed', (e) => {
          if (e.root === file.root && refs.some((r) => e.kinds.some((k) => affects(r, k)))) this.scheduleReload();
        }),
        on('changes.updated', (e) => {
          if (e.project === useProject.getState().project?.id) this.scheduleReload();
        }),
      );
      const focus = () => this.scheduleReload();
      window.addEventListener('focus', focus);
      this.offs.push(() => window.removeEventListener('focus', focus));
    }
  }

  /** 重新显示一份保留着编辑的文档。 */
  revive() {
    this.disposed = false;
    this.release();
    this.watch();
    void this.load();
  }

  get state() {
    return this.store.getState();
  }

  private scheduleReload() {
    clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => void this.load(), 120);
  }

  async load(): Promise<void> {
    const seq = ++this.seq;
    const touched = this.touched;
    const { file } = this;
    try {
      if (isConflictDiff(file)) {
        try {
          const merge = await rpc('conflict.load', { file: fileId(file) });
          if (seq === this.seq && !this.disposed) this.store.setState({ phase: 'ready', merge: conflictTriple(merge) }, true);
          return;
        } catch (e) {
          // 冲突已在别处解决：按普通改动显示。
          if (toRpcError(e).code !== 'notConflicted') throw e;
        }
      }
      if (file.middle) {
        const { left, middle, right } = file;
        const [l, m, r] = await Promise.all([left, middle, right].map((s) => rpc('content.load', { ref: s.ref })));
        if (seq === this.seq && !this.disposed)
          this.store.setState({ phase: 'ready', merge: { path: file.path, left: l, base: m, right: r, titles: { left: left.title, base: middle.title, right: right.title } } }, true);
        return;
      }
      const [pair, hunks] = await Promise.all([rpc('diff.load', { left: file.left.ref, right: file.right.ref }), this.fetchHunks()]);
      if (seq !== this.seq || this.disposed) return;
      if (touched !== this.touched) return this.scheduleReload();
      // 只有预览时没有改动块的归属，按普通差异显示。
      this.accept(pair.left, pair.right, pair.left.tooLarge || pair.right.tooLarge ? undefined : hunks);
    } catch (e) {
      if (seq !== this.seq || this.disposed) return;
      const error = toRpcError(e);
      if (error.canceled) return;
      this.store.setState({ phase: 'error', error });
    }
  }

  private async fetchHunks(): Promise<Hunks | undefined> {
    const { file } = this;
    const project = useProject.getState().project;
    if (!file.local || !project || (file.status !== 'modified' && file.status !== 'renamed')) return undefined;
    return rpc('changes.hunks', { project: project.id, file: fileId(file) }).catch(() => undefined);
  }

  private accept(left: ContentPayload, right: ContentPayload, hunks: Hunks | undefined) {
    const s = this.state;
    const next: Partial<DocState> = { phase: 'ready', error: undefined, merge: undefined };
    const take = (side: Side, payload: ContentPayload) => {
      const old = s[side];
      if (old && old.payload.hash === payload.hash && old.payload.exists === payload.exists && old.payload.eol === payload.eol && old.payload.encoding === payload.encoding) {
        // 磁盘又变回编辑之前的内容，冲突不复存在。
        if (s.external?.side === side) next.external = undefined;
        return;
      }
      if (old && old.text !== old.saved) {
        // 编辑内容恰好已是磁盘内容则视为已保存。
        if (payload.text !== old.text || payload.binary) return void (next.external = { side, payload });
      }
      next[side] = { payload, text: payload.text, saved: payload.text };
    };
    take('left', left);
    take('right', right);
    if (hunks && (!s.hunks || hunks.workHash !== s.hunks.workHash || JSON.stringify(hunks.hunks) !== JSON.stringify(s.hunks.hunks))) next.hunks = hunks;
    if (!hunks && s.hunks) next.hunks = undefined;
    this.store.setState(next);
    if (s.external && !this.state.external) void this.flush();
  }

  /** 用户编辑。now 为真时立即写回（按块应用），否则稍作停顿再写。 */
  edit(side: Side, text: string, now = false) {
    const cur = this.state[side];
    if (!cur || cur.text === text) return;
    this.touched++;
    this.store.setState({ [side]: { ...cur, text } });
    const kind = this.file[side].ref.kind;
    if (kind !== 'worktree' && kind !== 'index') return;
    clearTimeout(this.timers[side]);
    // 换文件时旧内容会多留片刻，此时仍可能收到最后的输入。
    if (this.disposed) {
      retired.add(this);
      return void this.retire();
    }
    if (now) void this.save(side);
    else this.timers[side] = setTimeout(() => void this.save(side), SAVE_DELAY);
  }

  /** 立即写回所有未保存的编辑。 */
  async flush(): Promise<void> {
    await Promise.all((['left', 'right'] as const).map((s) => this.save(s)));
  }

  get dirty() {
    const live = (s: Side) => isLive(this.file[s].ref) && this.state[s] && this.state[s]!.text !== this.state[s]!.saved;
    return !!live('left') || !!live('right');
  }

  private save(side: Side): Promise<void> {
    clearTimeout(this.timers[side]);
    this.saving = this.saving.then(() => this.write(side));
    return this.saving;
  }

  private async write(side: Side) {
    const cur = this.state[side];
    const ref = this.file[side].ref;
    if (!cur || cur.text === cur.saved || this.state.external || (ref.kind !== 'worktree' && ref.kind !== 'index')) return;
    const { text, payload } = cur;
    const args = { file: { root: ref.root, path: ref.path }, text, encoding: payload.encoding, bom: payload.bom, eol: payload.eol };
    try {
      let hash: string;
      if (ref.kind === 'worktree') hash = (await rpc('content.save', { ...args, expectedHash: payload.exists ? payload.hash : null })).hash;
      else {
        await rpc('stage.writeIndex', { ...args, expectedHash: payload.exists ? payload.hash : null });
        const now = await rpc('content.load', { ref });
        // 写完又立刻被别人改掉时不能认作自己的版本，否则下次写回会盖掉它。
        hash = now.text === text ? now.hash : '';
      }
      this.touched++;
      const after = this.state[side]!;
      this.store.setState({ [side]: { payload: { ...payload, hash, exists: true, text }, text: after.text, saved: text } });
      if (!hash) this.scheduleReload();
      if (this.disposed) return;
      const hunks = await this.fetchHunks();
      const now = this.state[side]!;
      if (hunks && hunks.workHash === now.payload.hash) this.store.setState({ hunks });
    } catch (e) {
      const err = toRpcError(e);
      if (err.code === 'fileChanged') {
        try {
          const payload = await rpc('content.load', { ref });
          const at = this.state[side]!;
          // 等待期间用户可能已作出选择，此时没有编辑需要保护。
          if (at.text === at.saved) this.scheduleReload();
          else this.store.setState({ external: { side, payload } });
          return;
        } catch {
          // 连读取也失败时按普通错误提示。
        }
      }
      notifyError(tr(`Cannot Save ${this.file.path}`, `无法保存 ${this.file.path}`), err);
    }
  }

  /** 编辑暂存区时，被改动的是暂存内容而不是磁盘文件。 */
  get externalStaged() {
    const { external } = this.state;
    return !!external && this.file[external.side].ref.kind === 'index';
  }

  private get externalText() {
    const { path } = this.file;
    return this.externalStaged
      ? tr(`The staged content of “${path}” was changed while it has unsaved edits.`, `“${path}” 有未保存的编辑，而暂存区中的内容已被修改。`)
      : tr(`“${path}” was changed on disk while it has unsaved edits.`, `“${path}” 有未保存的编辑，而磁盘上的内容已被修改。`);
  }

  get loadExternalText() {
    return this.externalStaged ? tr('Load Staged Changes', '载入暂存区的更改') : tr('Load File System Changes', '载入磁盘上的更改');
  }

  /** 磁盘内容与未保存的编辑冲突后的选择。 */
  resolveExternal(use: 'disk' | 'mine') {
    const { external } = this.state;
    if (!external) return;
    const { side, payload } = external;
    const cur = this.state[side]!;
    this.touched++;
    const text = use === 'disk' ? payload.text : cur.text;
    this.store.setState({ external: undefined, [side]: { payload, text, saved: payload.text } });
    if (use === 'mine') void this.save(side);
    else this.scheduleReload();
  }

  /** 放弃未写回的编辑。 */
  private discard() {
    if (this.state.external) this.resolveExternal('disk');
    this.touched++;
    for (const side of ['left', 'right'] as const) {
      const cur = this.state[side];
      if (cur && isLive(this.file[side].ref) && cur.text !== cur.saved) this.store.setState({ [side]: { ...cur, text: cur.saved } });
    }
    this.release();
  }

  private get noteKey() {
    return `diff.unsaved:${this.key}`;
  }

  private release() {
    if (retired.delete(this)) removeNotification(this.noteKey);
  }

  /** 离开前写回；写不回去时询问。返回 false 表示留下继续编辑。 */
  async settle(): Promise<boolean> {
    await this.flush();
    while (this.dirty) {
      const { path } = this.file;
      const title = tr('Unsaved Changes', '未保存的更改');
      if (this.state.external) {
        const r = await confirm({
          title,
          message: this.externalText,
          okText: tr('Keep Memory Changes', '保留我的编辑'),
          extra: this.loadExternalText,
          type: 'warning',
        });
        if (!r) return false;
        if (r === 'ok') this.resolveExternal('mine');
        else this.discard();
      } else {
        const r = await confirm({
          title,
          message: tr(`“${path}” could not be saved. Close it and discard your edits?`, `“${path}” 未能保存。关闭并放弃你的编辑？`),
          okText: tr('Discard Changes', '放弃更改'),
          type: 'warning',
          danger: true,
        });
        if (!r) return false;
        this.discard();
      }
      await this.flush();
    }
    this.release();
    return true;
  }

  /** 界面不再显示时调用。没有机会当场询问，写不回去的编辑保留下来并通知。 */
  dispose() {
    this.disposed = true;
    shown.delete(this);
    clearTimeout(this.reloadTimer);
    this.offs.forEach((f) => f());
    this.offs = [];
    if (!this.dirty) return;
    retired.add(this);
    void this.retire();
  }

  private async retire() {
    await this.flush();
    if (!this.disposed) return;
    if (!this.dirty) return this.release();
    const { file } = this;
    const external = !!this.state.external;
    notify({
      type: 'warning',
      key: this.noteKey,
      sticky: true,
      title: tr('Unsaved Changes', '未保存的更改'),
      content: external
        ? this.externalText
        : tr(`“${file.path}” could not be saved. Your edits are kept until you decide.`, `“${file.path}” 未能保存，你的编辑会保留到你作出决定。`),
      actions: [
        { text: tr('Show Diff', '显示差异'), run: () => services.openDiff({ key: this.noteKey, title: file.path.slice(file.path.lastIndexOf('/') + 1), index: 0, files: [file] }) },
        {
          text: external ? tr('Keep Memory Changes', '保留我的编辑') : tr('Try Again', '重试'),
          run: () => {
            this.resolveExternal('mine');
            return this.retire();
          },
        },
        { text: external ? this.loadExternalText : tr('Discard Changes', '放弃更改'), run: () => this.discard() },
      ],
    });
  }
}
