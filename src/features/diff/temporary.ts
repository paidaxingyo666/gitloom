/** 临时比较：剪贴板、空白差异与任意两个文件。两侧可以交换。 */
import { EditorView } from '@codemirror/view';
import { readClipboard } from '@/app/editing';
import type { FileId } from '@/api/contract';
import { tr } from '@/i18n';
import type { DiffFile, DiffRequest, DiffSide } from '@/services';
import { activeDiff } from './controller';
import type { FileInfo } from './FileDiff';
import { openDiff } from './open';

let seq = 0;

const textSide = (text: string, title: string, name: string, editable = false): DiffSide => ({ ref: { kind: 'text', text, name }, title, editable });
const name = (path: string) => path.slice(path.lastIndexOf('/') + 1);

function show(file: Pick<DiffFile, 'root' | 'path' | 'left' | 'right'>, title: string) {
  openDiff({ key: `temporary-diff:${++seq}`, title, files: [{ ...file, status: 'modified' }], index: 0, swappable: true });
}

/** 当前编辑器与它所属的文件。 */
function source(): { view: EditorView; file: DiffFile | null; side: DiffSide | null } | null {
  const c = activeDiff();
  const own = c?.api?.editor()?.view;
  if (c && own) return { view: own, file: c.file, side: c.file && c.view.viewer === 'side' ? c.file[c.api!.caret().side] : null };
  const el = document.activeElement?.closest<HTMLElement>('.cm-editor');
  const view = el && EditorView.findFromDOM(el);
  return view ? { view, file: null, side: null } : null;
}

export const canCompareClipboard = () => !!source();

/** 剪贴板（左）与当前编辑器或选中的文字（右）。 */
export async function compareWithClipboard() {
  const s = source();
  if (!s) return;
  const { state } = s.view;
  const sel = state.selection.main;
  const path = s.file?.path ?? '';
  const clip = textSide(await readClipboard(), tr('From clipboard', '来自剪贴板'), name(path), true);
  const whole = s.side && s.side.ref.kind !== 'text' ? s.side : textSide(state.doc.toString(), path ? name(path) : tr('Editor', '编辑器'), name(path));
  const right = sel.empty ? whole : textSide(state.sliceDoc(sel.from, sel.to), path ? tr(`Selection from ${name(path)}`, `${name(path)} 中的选中内容`) : tr('Selection from Editor', '编辑器中的选中内容'), name(path));
  show({ root: s.file?.root ?? '', path: path || 'text.txt', left: clip, right }, path ? tr(`Clipboard vs ${name(path)}`, `剪贴板与 ${name(path)}`) : tr('Clipboard vs Editor', '剪贴板与编辑器'));
}

/** 两个可编辑的空白编辑器，用于临时粘贴比较。 */
export function openBlankDiff() {
  show({ root: '', path: 'text.txt', left: textSide('', '', '', true), right: textSide('', '', '', true) }, tr('Blank Diff', '空白差异'));
}

/** 比较工作区中的任意两个文件。 */
export function compareFiles(a: FileId, b: FileId) {
  const side = (f: FileId): DiffSide => ({ ref: { kind: 'worktree', root: f.root, path: f.path }, title: f.path, editable: true });
  show({ root: b.root, path: b.path, left: side(a), right: side(b) }, `${name(a.path)} vs ${name(b.path)}`);
}

/** 交换两侧；临时文本带上尚未保存的编辑。 */
export function swapped(r: DiffRequest, info: FileInfo): DiffRequest {
  const f = r.files[r.index];
  const keep = (s: 'left' | 'right'): DiffSide => (f[s].ref.kind === 'text' ? { ...f[s], ref: { ...f[s].ref, text: info.state[s]?.text ?? f[s].ref.text } } : f[s]);
  const next = { ...f, left: keep('right'), right: keep('left') };
  return { ...r, files: r.files.map((x, i) => (i === r.index ? next : x)) };
}
