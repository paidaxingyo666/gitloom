/** 修正提交：开关、目标提交、载入原消息与作者、退出时恢复。规则见规格第 8 节。 */
import { create } from 'zustand';
import { rpc, toRpcError } from '@/api/client';
import type { FileChange, Hash, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { useProject } from '@/state/project';
import { messageBox } from '@/ui';
import { includedItems, useInclusion } from './inclusion';
import { flushDraft, freezeMessage, loadMessage, saveToHistory, useCommitInfo, useMessage, type LoadedMessage } from './message';
import { authorText, getAuthor, setAuthor, type AuthorInfo } from './options';
import { focusMessage } from './common';

export interface AmendTarget {
  hash: Hash;
  subject: string;
}

interface State {
  on: boolean;
  /** 指定的较早提交；null 表示最后一次提交。 */
  target: AmendTarget | null;
  loading: boolean;
  /** 单仓库时在树中显示的原提交。 */
  commit: { root: Root; hash: Hash; subject: string; files: FileChange[]; otherCommitter: boolean } | null;
}

export const useAmend = create<State>(() => ({ on: false, target: null, loading: false, commit: null }));

/** 进入修正前的消息与作者；没改过修正内容就原样恢复。 */
let before: { text: string; loaded: LoadedMessage; author: AuthorInfo } | null = null;
let loadedText = '';
let loadedAuthor = '';
let seq = 0;

const isSingle = () => useProject.getState().repos.length === 1;
const sameText = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();

export const canAmend = () => !!useCommitInfo.getState().info?.roots.some((r) => r.lastCommit);
/** 单仓库时可以选择更早的未推送提交。 */
export const canPickTarget = () => isSingle();

export async function setAmend(on: boolean, target: AmendTarget | null = null): Promise<void> {
  const s = useAmend.getState();
  if (on === s.on && s.target?.hash === target?.hash) return;
  const run = ++seq;
  if (!on) {
    useAmend.setState({ on: false, target: null, loading: false, commit: null });
    restore();
    return;
  }
  const m = useMessage.getState();
  if (!s.on) before = { text: m.text, loaded: m.loaded, author: getAuthor() };
  // 冻结之后不再存草稿。
  void flushDraft();
  useMessage.setState({ frozen: true });
  useAmend.setState({ on: true, target, loading: true });
  try {
    const details = await load(target);
    if (run !== seq) return;
    if (details) {
      useAmend.setState({ loading: false, commit: details.commit });
      if (details.author !== null) {
        loadedAuthor = details.author;
        setAuthor({ ...getAuthor(), author: details.author });
      }
      // 多仓库时只在用户没写过消息时载入。
      const cur = useMessage.getState().text;
      const replace = isSingle() || !before!.text.trim() || sameText(cur, before!.loaded.text) || sameText(cur, loadedText);
      if (replace && !sameText(cur, details.message)) {
        if (!sameText(cur, loadedText)) void saveToHistory(cur).catch(() => {});
        loadMessage({ text: details.message, disposable: false });
      }
      loadedText = details.message;
      focusMessage();
    } else useAmend.setState({ loading: false });
  } catch (e) {
    if (run !== seq) return;
    useAmend.setState({ loading: false });
    await messageBox({
      title: tr('Commit Message Not Loaded', '提交消息未加载'),
      message: `${tr('Could not load commit message of the commit to amend.', '无法加载要修正的提交的消息。')}\n${toRpcError(e).message}`,
      type: 'error',
    });
  }
}

async function load(target: AmendTarget | null) {
  const info = useCommitInfo.getState().info;
  if (!info) return null;
  if (!isSingle()) {
    const roots = new Set(includedItems().map((i) => i.root));
    const messages = info.roots.filter((r) => roots.has(r.root) && r.lastCommit).map((r) => r.lastCommit!.message);
    return { message: [...new Set(messages)].join('\n'), author: null, commit: null };
  }
  const r = info.roots[0];
  const hash = target?.hash ?? r.lastCommit?.hash;
  if (!hash) return null;
  const [[d], files] = await Promise.all([rpc('log.details', { commits: [{ root: r.root, hash }] }), rpc('commit.amendChanges', { root: r.root, commit: hash })]);
  if (!d) throw new Error(tr('The commit was not found', '找不到该提交'));
  const mine = r.identity && r.identity.name === d.author.name && r.identity.email === d.author.email;
  const otherCommitter = !!r.identity && (r.identity.name !== d.committer.name || r.identity.email !== d.committer.email);
  return { message: d.message.replace(/\n+$/, ''), author: mine ? '' : authorText(d.author), commit: { root: r.root, hash, subject: d.subject, files, otherCommitter } };
}

function restore() {
  if (!before) return;
  const b = before;
  before = null;
  if (getAuthor().author === loadedAuthor) setAuthor(b.author);
  if (useMessage.getState().text === loadedText) useMessage.setState({ text: b.text, loaded: b.loaded });
  loadedText = loadedAuthor = '';
  freezeMessage(false);
}

/** 提交结束后关闭开关；成功时消息由提交流程重新载入。 */
export function endAmend(success: boolean) {
  seq++;
  if (!useAmend.getState().on) return;
  useAmend.setState({ on: false, target: null, loading: false, commit: null });
  if (success) {
    before = null;
    loadedText = loadedAuthor = '';
  } else {
    // 失败后保留用户编辑的内容，只恢复冻结状态。
    before = null;
    freezeMessage(false);
  }
}

export async function amendTargets(): Promise<AmendTarget[]> {
  const root = useProject.getState().repos[0]?.root;
  return root ? rpc('commit.amendTargets', { root }) : [];
}

export function initAmend() {
  useProject.subscribe((s, prev) => {
    if (s.project?.id !== prev.project?.id) {
      seq++;
      before = null;
      useAmend.setState({ on: false, target: null, loading: false, commit: null });
    }
  });
  // 外部移动了 HEAD：重新载入将被修正的提交。
  useCommitInfo.subscribe((s, prev) => {
    const a = useAmend.getState();
    if (!a.on || !a.commit || a.target || !s.info || !prev.info) return;
    const head = s.info.roots[0]?.lastCommit?.hash;
    if (head && head !== a.commit.hash && !busy) {
      useAmend.setState({ on: false });
      void setAmend(true);
    }
  });
  // 多仓库：勾选了别的仓库后重新拼接各仓库的原消息。
  let roots = '';
  useInclusion.subscribe(() => {
    if (!useAmend.getState().on || isSingle() || busy) return;
    const now = [...new Set(includedItems().map((i) => i.root))].sort().join('\n');
    if (now === roots) return;
    roots = now;
    if (useMessage.getState().text !== loadedText) return;
    void load(null).then((d) => {
      if (!d || !useAmend.getState().on || useMessage.getState().text !== loadedText) return;
      loadedText = d.message;
      loadMessage({ text: d.message, disposable: false });
    });
  });
}

let busy = false;
/** 提交执行期间 HEAD 的变化由提交流程自己处理。 */
export const setAmendBusy = (b: boolean) => void (busy = b);
