/** 过滤按钮弹出的菜单：分支、用户、日期、路径。 */
import { rpc } from '@/api/client';
import type { MouseEvent } from 'react';
import type { LogFilter, RepoInfo, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { notifyError } from '@/state/notifications';
import { currentProject, useProject } from '@/state/project';
import { choose, cx, Icon, openMenuAt } from '@/ui';
import type { Anchor, ListItem, MenuEntry } from '@/ui';
import { branchValueText, ME, parsePath, parseUser, parseValues, pathText, userValueText, valuesText, visibleRoots, type PathValue } from './filters';
import { shorten } from './format';
import type { LogModel } from './model';
import { editValues } from './MultiLinePopup';
import { choosePaths } from './PathTreeDialog';
import { choosePeriod } from './PeriodDialog';
import { addRecent, useLogTabs } from './tabs';
import { userNames } from './users';

const SELECT = () => tr('Select…', '选择…');
const compare = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });
const natural = (list: Iterable<string>) => [...new Set(list)].sort(compare);

// ── 分支 ──

type BranchKind = 'local' | 'remote';
type Choice = { t: 'edit' } | { t: 'values'; values: string[] };

function BranchStar({ name, kind }: { name: string; kind: BranchKind }) {
  const repos = useProject((s) => s.repos);
  const owners = repos.filter((r) => (kind === 'local' ? r.localBranches : r.remoteBranches).some((b) => b.name === name));
  const on = isFavorite(owners, name, kind);
  const toggle = (e: MouseEvent) => {
    e.stopPropagation();
    Promise.all(owners.map((r) => rpc('repo.setFavorite', { root: r.root, kind, name, favorite: !on }))).catch((err) => notifyError(tr('Cannot change favorites', '无法更改收藏'), err));
  };
  return (
    <span className={cx('log-star', on && 'log-star-on')} role="button" aria-label={on ? tr('Unmark as Favorite', '取消收藏') : tr('Mark as Favorite', '收藏')} onClick={toggle}>
      <Icon name={on ? 'favorite' : 'favoriteEmpty'} />
    </span>
  );
}
const isFavorite = (repos: readonly RepoInfo[], name: string, kind: BranchKind) => repos.some((r) => (kind === 'local' ? r.localBranches : r.remoteBranches).some((b) => b.name === name && b.favorite));

function branchItem(name: string, kind: BranchKind): ListItem<Choice> {
  return { value: { t: 'values', values: [name] }, text: name, iconNode: <BranchStar name={name} kind={kind} /> };
}

const visibleRepos = (f: LogFilter) => {
  const { repos } = useProject.getState();
  const roots = visibleRoots(f, repos.map((r) => r.root));
  return repos.filter((r) => roots.includes(r.root));
};

const recentItem = <T,>(value: T, text: string, title: string): ListItem<T> => ({ value, text, tooltip: title === text ? undefined : title });

export async function openBranchFilter(model: LogModel, anchor: Anchor) {
  const filter = model.state.getState().filter;
  const repos = visibleRepos(filter);
  const locals = natural(repos.flatMap((r) => r.localBranches.map((b) => b.name)));
  const remotes = natural(repos.flatMap((r) => r.remoteBranches.map((b) => b.name)));
  const exists = new Set(['HEAD', ...locals, ...remotes]);
  const all = [...locals.map((n) => branchItem(n, 'local')), ...remotes.map((n) => branchItem(n, 'remote'))];
  const favorites = [...locals.filter((n) => isFavorite(repos, n, 'local')).map((n) => branchItem(n, 'local')), ...remotes.filter((n) => isFavorite(repos, n, 'remote')).map((n) => branchItem(n, 'remote'))];
  const recent = useLogTabs.getState().recent.branches.filter((v) => v.every((b) => exists.has(b.replace(/^-/, '')) || !/^-?[\w./-]+$/.test(b) || b.includes('..')));

  const head: ListItem<Choice> = { value: { t: 'values', values: ['HEAD'] }, text: 'HEAD' };
  const items: ListItem<Choice>[] = [{ value: { t: 'edit' }, text: SELECT() }, head];
  if (recent.length) items.push({ value: { t: 'edit' }, text: tr('Recent', '最近'), children: recent.map((v) => recentItem<Choice>({ t: 'values', values: v }, valuesText(v, branchValueText, 40), v.join(', '))) });
  if (favorites.length > 1) items.push({ value: { t: 'values', values: favorites.map((f) => f.text) }, text: tr('Favorites', '收藏') });
  items.push(...favorites);
  const groups: ListItem<Choice>[] = [];
  if (locals.length) groups.push({ value: { t: 'edit' }, text: tr('Local', '本地'), children: locals.map((n) => branchItem(n, 'local')) });
  for (const remote of natural(repos.flatMap((r) => r.remotes.map((x) => x.name)))) {
    const names = natural(repos.flatMap((r) => r.remoteBranches.filter((b) => b.remote === remote).map((b) => b.name)));
    if (names.length) groups.push({ value: { t: 'edit' }, text: `${remote}/…`, children: names.map((n) => branchItem(n, 'remote')) });
  }
  if (groups.length) items.push({ ...groups[0], separatorAbove: true }, ...groups.slice(1));

  const pick = await choose<Choice>({ items, searchItems: [head, ...all], anchor, minWidth: 180 });
  if (!pick) return;
  if (pick.t === 'values') return applyBranches(model, pick.values);
  const names = [...exists];
  const text = await editValues({
    title: tr('Branch', '分支'), anchor, initial: filter.branches ?? [], separator: '|', branches: true,
    complete: (w) => rank(names, w),
  });
  if (text !== undefined) applyBranches(model, parseValues(text));
}

function applyBranches(model: LogModel, values: string[]) {
  if (values.length) addRecent('branches', values);
  void model.updateFilter({ branches: values.length ? values : undefined });
}

/** 前缀匹配在前，其次为包含。 */
function rank(names: string[], word: string): string[] {
  const w = word.toLowerCase();
  const starts = names.filter((n) => n.toLowerCase().startsWith(w));
  return [...starts, ...names.filter((n) => !n.toLowerCase().startsWith(w) && n.toLowerCase().includes(w))];
}

// ── 用户 ──

export async function openUserFilter(model: LogModel, anchor: Anchor) {
  // 作者列表在大仓库里要算一会儿，菜单先打开，搜索项在取得后可用。
  let names: string[] = [];
  const loading = userNames();
  try {
    names = await Promise.race([loading, new Promise<string[]>((r) => setTimeout(() => r([]), 300))]);
  } catch (e) {
    notifyError(tr('Cannot load authors', '无法加载作者'), e);
  }
  const me = tr('me', '我');
  const recent = useLogTabs.getState().recent.users;
  const items: ListItem<Choice>[] = [{ value: { t: 'edit' }, text: SELECT() }, { value: { t: 'values', values: [ME] }, text: me }];
  recent
    .filter((v) => !(v.length === 1 && v[0] === ME))
    .forEach((v, i) => items.push({ ...recentItem<Choice>({ t: 'values', values: v }, valuesText(v, userValueText, 40), v.map(userValueText).join(', ')), separatorAbove: i === 0 ? tr('Recent', '最近') : undefined }));
  const pick = await choose<Choice>({
    items, anchor, minWidth: 180,
    searchItems: names.length ? [items[1], ...names.map((n): ListItem<Choice> => ({ value: { t: 'values', values: [n] }, text: n }))] : undefined,
  });
  if (!pick) return;
  if (pick.t === 'values') return applyUsers(model, pick.values);
  const text = await editValues({
    title: tr('User', '用户'), anchor, separator: '|', initial: (model.state.getState().filter.users ?? []).map(userValueText),
    complete: async (w) => rank([me, ...(await loading)], w),
  });
  if (text !== undefined) applyUsers(model, parseValues(text).map(parseUser));
}

function applyUsers(model: LogModel, values: string[]) {
  if (values.length) addRecent('users', values);
  void model.updateFilter({ users: values.length ? values : undefined });
}

// ── 日期 ──

const DAY = 86_400_000;
export function openDateFilter(model: LogModel, anchor: Anchor) {
  const since = (days: number) => () => model.updateFilter({ after: Date.now() - days * DAY, before: undefined });
  openMenuAt(anchor, [
    {
      text: SELECT(),
      run: async () => {
        const { after, before } = model.state.getState().filter;
        const p = await choosePeriod({ after, before });
        if (p) await model.updateFilter({ after: p.after, before: p.before });
      },
    },
    { text: tr('Last 24 hours', '最近 24 小时'), run: since(1) },
    { text: tr('Last 7 days', '最近 7 天'), run: since(7) },
  ], { selectFirst: true, label: tr('Date', '日期') });
}

// ── 路径 ──

const ROOTS_LIMIT = 15;

/** 菜单由点击触发时取得修饰键；键盘触发时没有。 */
const onlyThis = () => {
  const e = window.event;
  return e instanceof globalThis.MouseEvent && (isMac ? e.metaKey : e.ctrlKey);
};

export function toggleRoot(f: LogFilter, all: Root[], root: Root, only: boolean): Partial<LogFilter> {
  const rootsOnly = (roots: Root[]): Partial<LogFilter> => ({ paths: undefined, roots: roots.length === all.length ? undefined : roots });
  if (only || f.paths?.length) return rootsOnly([root]);
  const visible = visibleRoots(f, all);
  return rootsOnly(visible.includes(root) ? visible.filter((r) => r !== root) : all.filter((r) => r === root || visible.includes(r)));
}

export function openPathFilter(model: LogModel, anchor: Anchor) {
  const { repos } = useProject.getState();
  const all = repos.map((r) => r.root);
  const entries = (): MenuEntry[] => {
    const f = model.state.getState().filter;
    const visible = visibleRoots(f, all);
    const roots: MenuEntry[] =
      repos.length > 1
        ? [
            { header: tr('Roots', '根') },
            ...repos.map((r) => ({
              text: r.name, checked: visible.includes(r.root), keepOpen: true,
              tooltip: tr(`${isMac ? '⌘ ' : 'Ctrl'}+Click to only see "${r.name}"`, `${isMac ? '⌘ ' : 'Ctrl'}+点击只看“${r.name}”`),
              run: () => model.updateFilter(toggleRoot(f, all, r.root, onlyThis())),
            })),
          ]
        : [];
    const valid = useLogTabs.getState().recent.paths.filter((v) => v.every((p) => all.includes(p.root)));
    const recent: MenuEntry[] = valid.length ? [{ header: tr('Recent', '最近') }, ...valid.map((v) => ({ text: pathsText(v, repos, 40), tooltip: v.map((p) => pathText(p, repos)).join('\n'), run: () => applyPaths(model, v) }))] : [];
    return [
      { text: SELECT(), run: () => editPaths(model, anchor) },
      {
        text: tr('Select in Tree…', '在树中选择…'),
        run: async () => {
          const v = await choosePaths(f.paths ?? []);
          if (v) applyPaths(model, v);
        },
      },
      ...(repos.length > ROOTS_LIMIT ? [...recent, ...roots] : [...roots, ...recent]),
    ];
  };
  openMenuAt(anchor, entries, { selectFirst: true, label: tr('Paths', '路径') });
}

async function editPaths(model: LogModel, anchor: Anchor) {
  const { repos } = useProject.getState();
  const project = currentProject().id;
  const text = await editValues({
    title: tr('Paths', '路径'), anchor, separator: null,
    initial: (model.state.getState().filter.paths ?? []).map((p) => pathText(p, repos)),
    complete: async (w) => (await rpc('log.completePath', { project, query: w.replace(/\\/g, '/'), limit: 30 })).map((p) => pathText(p, repos)),
    validate: (t) => {
      const bad = lines(t).find((l) => !parsePath(l, repos));
      return bad === undefined ? null : tr(`Path is not under any repository: ${bad}`, `路径不在任何仓库中：${bad}`);
    },
  });
  if (text !== undefined) applyPaths(model, lines(text).map((l) => parsePath(l, repos)!));
}
const lines = (t: string) => t.split('\n').map((s) => s.trim()).filter(Boolean);

function applyPaths(model: LogModel, paths: PathValue[]) {
  if (paths.length) addRecent('paths', paths);
  void model.updateFilter({ paths: paths.length ? paths : undefined, roots: undefined });
}

export function pathsText(paths: PathValue[], repos: readonly RepoInfo[], max: number): string {
  const first = pathText(paths[0], repos);
  const more = paths.length > 1 ? ` + ${paths.length - 1}` : '';
  return shorten(first, max - more.length, Math.floor((max - more.length) * 0.6)) + more;
}

/** 按钮文字与提示；没有限定时为空。 */
export function pathsLabel(f: LogFilter, repos: readonly RepoInfo[]): { text: string; tooltip: string } | null {
  const list = (title: string, names: string[]) => [title, ...names.slice(0, 10), ...(names.length > 10 ? ['…'] : [])].join('\n');
  if (f.paths?.length) return { text: pathsText(f.paths, repos, 30), tooltip: list(tr('Paths:', '路径：'), f.paths.map((p) => pathText(p, repos))) };
  if (!f.roots) return null;
  const names = repos.filter((r) => f.roots!.includes(r.root)).map((r) => r.name);
  if (names.length === repos.length) return { text: tr('All', '全部'), tooltip: list(tr('Roots:', '根：'), names) };
  if (!names.length) return { text: tr('No roots', '无根'), tooltip: tr('No roots', '无根') };
  return { text: names.length > 1 ? `${names[0]} + ${names.length - 1}` : names[0], tooltip: list(tr('Roots:', '根：'), names) };
}
