/** 搁置、贮藏与补丁功能中不依赖界面和后端的规则。 */
import type { FileId, ParsedPatchFile, RepoPath, Root, ShelvedList } from '@/api/contract';
import { plural, tr } from '@/i18n';

// ── 路径 ──

const segments = (p: string) => p.split(/[\\/]/).filter(Boolean);
const slash = (p: string) => p.replace(/\\/g, '/').replace(/(.)\/+$/, '$1');

/** abs 位于 root 内时给出 `/` 分隔的相对路径（等于 root 时为空串），否则 null。 */
export function relativeTo(root: string, abs: string, win: boolean): string | null {
  const r = slash(root);
  const a = slash(abs);
  const [x, y] = win ? [r.toLowerCase(), a.toLowerCase()] : [r, a];
  if (x === y) return '';
  const prefix = x.endsWith('/') ? x : `${x}/`;
  return y.startsWith(prefix) ? a.slice(prefix.length) : null;
}

/** 绝对路径落在哪个仓库；嵌套时取最深的。 */
export function locate(roots: readonly Root[], abs: string, win: boolean): FileId | null {
  let best: FileId | null = null;
  for (const root of roots) {
    const path = relativeTo(root, abs, win);
    if (path !== null && (!best || root.length > best.root.length)) best = { root, path };
  }
  return best;
}

/** 解析 `.` 与 `..`，得到可比较的绝对路径（`/` 分隔）。 */
export function resolveAbs(base: string, rel: string): string {
  const b = slash(base);
  const out = b.split('/');
  for (const s of segments(rel)) {
    if (s === '..') {
      if (out.length > 1) out.pop();
    } else if (s !== '.') out.push(s);
  }
  return out.join('/') || '/';
}

// ── 补丁路径映射 ──

/** 用户对某个补丁文件的映射：在 base 目录下，忽略补丁路径开头的 strip 层。 */
export interface Mapping {
  /** 绝对路径，`/` 分隔；null 表示还没有找到基准。 */
  base: string | null;
  strip: number;
}

export const patchPath = (f: Pick<ParsedPatchFile, 'oldPath' | 'newPath'>): RepoPath => f.oldPath ?? f.newPath ?? '';
export const maxStrip = (f: Pick<ParsedPatchFile, 'oldPath' | 'newPath'>) => Math.max(0, segments(patchPath(f)).length - 1);

/** 从自动匹配到的目标反推基准目录。 */
export function mappingOf(f: ParsedPatchFile): Mapping {
  if (!f.target) return { base: null, strip: 0 };
  const kept = segments(patchPath(f)).length - f.strip;
  const target = segments(f.target.path);
  const root = slash(f.target.root);
  // 仓库根位于补丁基准目录之下：多出的层数在根之外。
  if (kept > target.length) return { base: root.split('/').slice(0, target.length - kept).join('/') || '/', strip: f.strip };
  return { base: [root === '/' ? '' : root, ...target.slice(0, target.length - kept)].join('/') || '/', strip: f.strip };
}

/** 映射指向的仓库内文件；落在所有仓库之外时为 null。 */
export function targetOf(f: Pick<ParsedPatchFile, 'oldPath' | 'newPath'>, m: Mapping, roots: readonly Root[], win: boolean): FileId | null {
  if (m.base === null) return null;
  const t = locate(roots, resolveAbs(m.base, segments(patchPath(f)).slice(m.strip).join('/')), win);
  return t?.path ? t : null;
}

export const sameMapping = (a: Mapping, b: Mapping) => a.base === b.base && a.strip === b.strip;

// ── 名称 ──

/** 取补丁的 Subject 作为变更列表名；没有时用文件名（去扩展名，`_` 换成空格）。 */
export function patchName(text: string, fileName?: string): string {
  const head = text.slice(0, 20000);
  const m = /^Subject:(?:[ \t]+\[PATCH[^\]]*\])?[ \t]*(.+)$/m.exec(head);
  const at = head.search(/^(diff --git |--- |Index: )/m);
  if (m && (at < 0 || m.index < at)) return m[1].trim();
  const name = fileName ? (segments(fileName).pop() ?? '') : '';
  return name.replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
}

const MAX_NAME = 100;
/** 由提交说明等得到合法文件名；Windows 保留名与结尾的点、空格一并处理。 */
export function suggestFileName(name: string, ext: string): string {
  const known = /\.(patch|diff)$/i.exec(name);
  const stem = (known ? name.slice(0, known.index) : name).trim();
  let s = stem.replace(/[\u0000-\u001f<>:"/\\|?*]+/g, '_').replace(/\s+/g, '_').slice(0, MAX_NAME - 10).replace(/[. ]+$/, '');
  if (!s || /^_+$/.test(s)) s = 'unnamed';
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) s += '_';
  return `${s}.${ext}`;
}

export const extensionOf = (path: string): 'patch' | 'diff' | null => (/\.(patch|diff)$/i.exec(path)?.[1].toLowerCase() as 'patch' | 'diff') ?? null;

/** 新建变更列表时避免重名：`name (1)`…… */
export function freeName(name: string, taken: readonly string[]): string {
  if (!taken.includes(name)) return name;
  for (let i = 1; ; i++) if (!taken.includes(`${name} (${i})`)) return `${name} (${i})`;
}

/** 文件所在仓库；分属多个仓库时为项目目录。 */
export function defaultBase(roots: readonly Root[], projectPath: string): string {
  const u = new Set(roots);
  return u.size === 1 ? [...u][0] : projectPath;
}

// ── 搁置列表 ──

export const isActive = (l: ShelvedList) => !l.recycled && !l.deleted;
export const byDate = (a: { time: number }, b: { time: number }) => b.time - a.time;

/** “one file、the 'X' changelist deleted from shelf successfully” 的主语。 */
export function deletedText(files: number, names: readonly string[]): string {
  const parts = [
    files > 0 && tr(files === 1 ? 'one file' : `${files} files`, `${files} 个文件`),
    names.length > 0 && tr(names.length === 1 ? `the '${names[0]}' changelist` : `${names.length} changelists`, names.length === 1 ? `变更列表 “${names[0]}”` : `${names.length} 个变更列表`),
  ].filter((x): x is string => !!x);
  return parts.join(tr(' and ', '和'));
}

export const filesText = (n: number) => tr(`${n} ${plural(n, 'file', 'files')}`, `${n} 个文件`);

/** 补丁错误码的说明。 */
export function reasonText(reason: string | undefined, message: string): string {
  switch (reason) {
    case 'missingBase': case 'notFound': return tr('file not found', '文件不存在');
    case 'fileExists': case 'targetExists': return tr('target file already exists', '目标文件已存在');
    case 'wouldOverwrite': return tr('would be overwritten by the rollback; move, delete or commit it first', '会被回滚覆盖，请先移走、删除或提交');
    case 'localChanges': return tr('file has other local changes', '文件还有其他本地更改');
    case 'binaryFile': return tr('target file is binary', '目标文件是二进制文件');
    case 'binaryMismatch': case 'binaryConflict': return tr('binary content does not match', '二进制内容不匹配');
    case 'lineEndings': return tr('the patch changes line endings, but the file uses different ones', '补丁要改换行符，但文件的换行符与补丁不符');
    case 'encoding': return tr("the file's encoding cannot represent the changes", '文件编码无法表示这些更改');
    case 'unsafePath': return tr('path is outside of the repository', '路径在仓库之外');
    case 'unsupported': case 'typeConflict': return tr('unsupported file type', '不支持的文件类型');
    case 'fileChanged': return tr('file was changed during the operation', '操作期间文件被修改');
    case 'isDirectory': return tr('path is a directory', '路径是一个目录');
    case 'shelfCorrupted': return tr('shelved content is damaged', '搁置的内容已损坏');
    case 'canceled': return tr('not applied because the operation was canceled', '操作已取消，未应用');
    case 'changelist': return tr('applied, but not moved to the changelist', '已应用，但未能移到变更列表');
    case 'index': return tr('applied, but the index was not updated', '已应用，但未能更新暂存区');
    default: return message;
  }
}
