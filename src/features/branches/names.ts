/** 分支名的清洗、截断、拆分与前缀目录（纯函数）。 */
import { lang, tr } from '@/i18n';

/** 键入时的清洗：保留末尾的 “/” 与 “.lock”，否则无法继续输入。 */
export function cleanOnTyping(text: string): string {
  return text
    .replace(/^[.\-/]/, '')
    .replace(/[~:^?*"[\\]+/g, '')
    .replace(/(@\{)+/g, '')
    .replace(/\/{2,}/g, '/')
    .replace(/\.{2,}/g, '.')
    .replace(/\.+\//g, '/')
    .replace(/\/\.+/g, '/')
    // eslint-disable-next-line no-control-regex
    .replace(/ +|[\u0000-\u001f\u007f]/g, '-');
}

/** 提交与校验时的清洗：再去掉末尾的 “.”、“/” 与 “.lock”。 */
export function cleanBranchName(text: string): string {
  return cleanOnTyping(text).replace(/([./]|\.lock)$/, '').trim();
}

const ELLIPSIS = '…';
const SUFFIX = 5;
const DELTA = 4;
const ISSUE = /\b[A-Z][A-Z0-9]+-\d+\b/;

const shorten = (s: string, max: number, suffix: number) => (s.length <= max ? s : `${s.slice(0, Math.max(0, max - suffix - 1))}${ELLIPSIS}${s.slice(s.length - suffix)}`);

/** 过长的名称保留末尾 5 个字符，且不截断第一个 issue 编号。 */
export function truncateName(name: string, max = 80): string {
  if (name.length <= max + DELTA) return name;
  const limit = max - 1;
  const byDefault = shorten(name, limit, SUFFIX);
  const issue = ISSUE.exec(name);
  if (!issue || byDefault.includes(issue[0])) return byDefault;
  const start = issue.index;
  const end = start + issue[0].length;
  if (end >= name.length - SUFFIX - DELTA) return shorten(name, limit, name.length - start);
  const prefix = limit - SUFFIX - issue[0].length;
  const head = Math.abs(start - prefix) <= DELTA ? name.slice(0, end) : `${name.slice(0, prefix)}${ELLIPSIS}${issue[0]}`;
  return `${head}${ELLIPSIS}${name.slice(-SUFFIX)}`;
}

/** 菜单文案里的分支名：40 字符截断并加引号。 */
export const quoted = (name: string) => (lang() === 'zh' ? `“${truncateName(name, 40)}”` : `'${truncateName(name, 40)}'`);

/** 按已知远程名做最长匹配拆分，远程名本身可能含 “/”。 */
export function splitRemote(full: string, remotes: readonly string[]): { remote: string; branch: string } | null {
  let best: string | null = null;
  for (const r of remotes) if (full.startsWith(`${r}/`) && full.length > r.length + 1 && (!best || r.length > best.length)) best = r;
  return best === null ? null : { remote: best, branch: full.slice(best.length + 1) };
}

/** 名称中出现的全部目录前缀：`a/b/c` → `a`、`a/b`。 */
export function directoriesOf(names: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const n of names) for (let i = n.indexOf('/'); i >= 0; i = n.indexOf('/', i + 1)) out.add(n.slice(0, i));
  return out;
}

/** Windows 无法落盘的名称，返回警告文字。 */
export function windowsNameWarning(name: string): string | null {
  const bad = /[<>|]/.test(name) || name.split('/').some((p) => /^(aux|con|nul|prn|com\d|lpt\d)(\.|$)/i.test(p));
  return bad ? tr('This name cannot be used on Windows', '该名称无法在 Windows 上使用') : null;
}

/** 最多列出 4 个名称。 */
export function joinLimited(names: string[], limit = 4): string {
  return names.length <= limit ? names.join(', ') : `${names.slice(0, limit).join(', ')} ${tr(`and ${names.length - limit} more`, `等 ${names.length} 个`)}`;
}
