/** 过滤条件的规整、显示文字、标签标题与最近使用记录。 */
import type { LogFilter, RepoInfo, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { isWindows } from '@/platform';
import { formatDate, shortHash, shorten } from './format';

export type PathValue = NonNullable<LogFilter['paths']>[number];
export const ME = '*';
export const isFullHash = (s: string) => /^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(s);

/** 去掉空值，使“没有过滤”总是空对象。roots 为空数组表示一个仓库都不看，保留。 */
export function normalizeFilter(f: LogFilter): LogFilter {
  const out: LogFilter = {};
  if (f.text?.trim()) {
    out.text = f.text.trim();
    if (f.regex) out.regex = true;
    if (f.matchCase) out.matchCase = true;
  }
  if (f.branches?.length) out.branches = f.branches;
  if (f.users?.length) out.users = f.users;
  if (f.after !== undefined) out.after = f.after;
  if (f.before !== undefined) out.before = f.before;
  if (f.paths?.length) out.paths = f.paths;
  else if (f.roots) out.roots = f.roots;
  if (f.noMerges) out.noMerges = true;
  return out;
}
export const isEmptyFilter = (f: LogFilter) => Object.keys(normalizeFilter(f)).length === 0;
export const sameFilter = (a: LogFilter, b: LogFilter) => JSON.stringify(normalizeFilter(a)) === JSON.stringify(normalizeFilter(b));

/** 与后端一致：全部为 7 位以上的哈希时按哈希查找。 */
export function hashesIn(text: string | undefined): string[] | null {
  const parts = (text ?? '').split(/[\s,;]+/).filter(Boolean);
  return parts.length && parts.every((p) => /^([0-9a-f]{7,40}|[0-9a-f]{64})$/i.test(p)) ? parts : null;
}

/** 恰好按一个分支过滤时返回它（排除项、区间、提交都不算）。 */
export function singleBranch(f: LogFilter): string | null {
  const b = f.branches;
  return b?.length === 1 && !b[0].startsWith('-') && !b[0].includes('..') && !isFullHash(b[0]) ? b[0] : null;
}

/** 多选编辑框：`|` 或换行分隔，去重保序。 */
export const parseValues = (text: string) => [...new Set(text.split(/[|\n]/).map((s) => s.trim()).filter(Boolean))];

const RANGE = /^([^.].*?)\.\.(?!\.)(.*)$/;
export function branchValueText(v: string): string {
  if (isFullHash(v)) return shortHash(v);
  const m = RANGE.exec(v);
  const short = (s: string) => (isFullHash(s) ? shortHash(s) : s);
  return m ? `${short(m[1])}..${short(m[2])}` : v;
}
export const userValueText = (v: string) => (v === ME ? tr('me', '我') : v);
export const parseUser = (v: string) => (v === 'me' || v === tr('me', '我') ? ME : v);

/** 按钮上 20 字符、菜单项里 40 字符。 */
export const valuesText = (values: string[], text: (v: string) => string, max = 20) => shorten(values.map(text).join('|'), max);

export function dateText(f: LogFilter): string {
  if (f.after !== undefined && f.before !== undefined) return `${formatDate(f.after)}-${formatDate(f.before)}`;
  if (f.after !== undefined) return tr(`Since ${formatDate(f.after)}`, `自 ${formatDate(f.after)}`);
  if (f.before !== undefined) return tr(`Until ${formatDate(f.before)}`, `至 ${formatDate(f.before)}`);
  return '';
}

const native = (p: string) => (isWindows ? p.replace(/\//g, '\\') : p);

/** 单仓库显示仓库内路径；多仓库前面加仓库名，等同于相对公共父目录。 */
export function pathText(p: PathValue, repos: readonly Pick<RepoInfo, 'root' | 'name'>[], system = true): string {
  const name = repos.length > 1 ? (repos.find((r) => r.root === p.root)?.name ?? p.root) : '';
  const joined = [name, p.path].filter(Boolean).join('/');
  const t = p.isDirectory && !joined.endsWith('/') ? `${joined}/` : joined;
  return system ? native(t) : t;
}

/** 解析编辑框中的一行路径；`/` 结尾为目录。无法对应到仓库时返回 null。 */
export function parsePath(text: string, repos: readonly Pick<RepoInfo, 'root' | 'name'>[]): PathValue | null {
  let t = text.trim();
  // Windows 上两种分隔符都接受；其他系统的反斜杠是合法的文件名字符。
  if (isWindows) t = t.replace(/\\/g, '/');
  const isDirectory = t.endsWith('/');
  t = t.replace(/\/+$/, '').replace(/^\.\//, '');
  const norm = (s: string) => (isWindows ? s.replace(/\\/g, '/').toLowerCase() : s);
  const byRoot = [...repos].sort((a, b) => b.root.length - a.root.length).find((r) => norm(t) === norm(r.root) || norm(t).startsWith(`${norm(r.root)}/`));
  if (byRoot) return { root: byRoot.root, path: t.slice(byRoot.root.length + 1), isDirectory: isDirectory || t.length <= byRoot.root.length };
  if (/^(\/|[a-z]:)/i.test(t)) return null;
  if (repos.length === 1) return t || isDirectory ? { root: repos[0].root, path: t, isDirectory: isDirectory || !t } : null;
  const hit = [...repos].sort((a, b) => b.name.length - a.name.length).find((r) => t === r.name || t.startsWith(`${r.name}/`));
  return hit ? { root: hit.root, path: t.slice(hit.name.length + 1), isDirectory: isDirectory || t === hit.name } : null;
}

export interface TitleOptions {
  firstParent?: boolean;
  linear?: boolean;
}

/** 标签标题（VcsLogTabsUtil）：各条件按键名排序；只有一个条件时省去介词。 */
export function filterTitle(f: LogFilter, o: TitleOptions, repos: readonly Pick<RepoInfo, 'root' | 'name'>[]): string {
  const opts = o.firstParent ? '--first-parent' : o.linear ? tr('linearized', '线性化') : '';
  const hashes = hashesIn(f.text);
  let body: string;
  if (hashes) body = hashes.map(shortHash).join(', ');
  else {
    const list = (v: string[]) => v.join(', ');
    const parts: [string, string][] = [];
    const isRange = (v: string) => RANGE.test(v);
    const branches = f.branches?.filter((b) => !isRange(b) && !isFullHash(b));
    const ranges = f.branches?.filter(isRange);
    const revs = f.branches?.filter(isFullHash);
    if (branches?.length) parts.push([list(branches), tr(`on ${list(branches)}`, `分支 ${list(branches)}`)]);
    if (f.after !== undefined || f.before !== undefined) {
      const [a, b] = [f.after, f.before].map((t) => (t === undefined ? '' : formatDate(t)));
      const plain = a && b ? tr(`between ${a} and ${b}`, `${a} 至 ${b}`) : a ? tr(`since ${a}`, `自 ${a}`) : tr(`until ${b}`, `至 ${b}`);
      parts.push([plain, a && b ? tr(`made between ${a} and ${b}`, `${a} 至 ${b}`) : a ? tr(`made since ${a}`, `自 ${a}`) : tr(`made until ${b}`, `至 ${b}`)]);
    }
    if (f.noMerges) parts.push(['--no-merges', '--no-merges']);
    if (ranges?.length) parts.push([list(ranges.map(branchValueText)), list(ranges.map(branchValueText))]);
    if (revs?.length) parts.push([list(revs.map(shortHash)), tr(`on ${list(revs.map(shortHash))}`, `提交 ${list(revs.map(shortHash))}`)]);
    if (f.roots) {
      const names = f.roots.length ? list(f.roots.map((r) => repos.find((x) => x.root === r)?.name ?? r)) : tr('No roots', '无仓库');
      parts.push([names, tr(`in ${names}`, `仓库 ${names}`)]);
    }
    if (f.paths?.length) {
      const names = list(f.paths.map((p) => pathText(p, repos)));
      parts.push([names, tr(`for ${names}`, `路径 ${names}`)]);
    }
    if (f.text) parts.push([f.text, tr(`containing ${f.text}`, `包含 ${f.text}`)]);
    if (f.users?.length) {
      const names = list(f.users.map(userValueText));
      parts.push([names, tr(`by ${names}`, `作者 ${names}`)]);
    }
    const prefix = parts.length > 1 || !!opts;
    body = parts.map((p) => p[prefix ? 1 : 0]).join(' ');
  }
  return shorten([opts, body].filter(Boolean).join(' '), 150, 20);
}

export function tabTitle(f: LogFilter, o: TitleOptions, repos: readonly Pick<RepoInfo, 'root' | 'name'>[]): string {
  const t = filterTitle(f, o, repos);
  return t ? `${tr('Log', '日志')}: ${t}` : tr('Log', '日志');
}

/** 过滤按路径或仓库限定后可见的仓库。 */
export function visibleRoots(f: LogFilter, all: Root[]): Root[] {
  if (f.paths?.length) return all.filter((r) => f.paths!.some((p) => p.root === r));
  return f.roots ? all.filter((r) => f.roots!.includes(r)) : all;
}

const RECENT_LIMIT = 10;
const setKey = (v: readonly unknown[]) => [...new Set(v.map((x) => JSON.stringify(x)))].sort().join('\n');

/** 最近用过的一组值，按集合相等去重。 */
export function pushRecent<T>(list: readonly T[][], value: T[]): T[][] {
  if (!value.length) return [...list];
  const key = setKey(value);
  return [value, ...list.filter((v) => setKey(v) !== key)].slice(0, RECENT_LIMIT);
}
