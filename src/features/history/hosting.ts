/** 在代码托管网站上打开提交或文件：由远程地址推出网页链接。 */
import type { FileId, Hash, LineRange, RepoPath, Root } from '@/api/contract';
import { rpc } from '@/api/client';
import { tr } from '@/i18n';
import { notifyError } from '@/state/notifications';
import { getRepo } from '@/state/project';
import { openExternal } from '@/ui';
import type { MenuEntry, ToolbarItem } from '@/ui';

interface FileLink {
  rev: string;
  path: string;
  directory: boolean;
  /** 1 起，含两端。 */
  lines?: [number, number];
}
interface Site {
  name: string;
  match: RegExp;
  /** 无点号的主机名是 ssh 配置里的别名，换成公共站点。 */
  domain?: string;
  commit(hash: string): string;
  file(f: FileLink): string;
}

const span = (sep: string, l?: [number, number]) => (l ? `${l[0]}${l[1] > l[0] ? sep + l[1] : ''}` : '');
const anchor = (sep: string, l?: [number, number]) => (l ? `#L${span(sep, l)}` : '');
const kind = (f: FileLink) => (f.directory ? 'tree' : 'blob');
const github = { commit: (h: string) => `/commit/${h}`, file: (f: FileLink) => `/${kind(f)}/${f.rev}/${f.path}${anchor('-L', f.lines)}` };
const gitea = { commit: github.commit, file: (f: FileLink) => `/src/commit/${f.rev}/${f.path}${anchor('-L', f.lines)}` };

const SITES: Site[] = [
  { name: 'GitHub', match: /github/i, domain: 'github.com', ...github },
  { name: 'GitLab', match: /gitlab|^framagit\.org$|^salsa\.debian\.org$/i, domain: 'gitlab.com', commit: (h) => `/-/commit/${h}`, file: (f) => `/-/${kind(f)}/${f.rev}/${f.path}${anchor('-', f.lines)}` },
  { name: 'Bitbucket', match: /(^|\.)bitbucket\.org$|^bitbucket[^.]*$/i, domain: 'bitbucket.org', commit: (h) => `/commits/${h}`, file: (f) => `/src/${f.rev}/${f.path}${f.lines ? `#lines-${span(':', f.lines)}` : ''}` },
  { name: 'Gitee', match: /gitee/i, domain: 'gitee.com', ...github },
  { name: 'Codeberg', match: /codeberg/i, domain: 'codeberg.org', ...gitea },
  { name: 'Gitea', match: /gitea|forgejo/i, ...gitea },
  {
    name: 'Azure DevOps', match: /^dev\.azure\.com$|\.visualstudio\.com$/i, commit: (h) => `/commit/${h}`,
    file: (f) => `?path=/${f.path}&version=GC${f.rev}${f.lines ? `&line=${f.lines[0]}&lineEnd=${f.lines[1] + 1}&lineStartColumn=1&lineEndColumn=1` : ''}`,
  },
];

export interface HostedRepo {
  site: string;
  /** 所有者/仓库。 */
  path: string;
  commit(hash: Hash): string;
  file(f: { rev: string; path: RepoPath; directory?: boolean; lines?: LineRange }): string;
}

/** 识别不出托管网站的地址（本地路径、自建的普通 git 服务）返回 null。 */
export function parseHosted(url: string): HostedRepo | null {
  const u = url.trim();
  const full = /^(https?|ssh|git|git\+ssh):\/\/(?:[^@/]*@)?([^/:]+)(?::(\d+))?\/(.+)$/i.exec(u);
  const short = full ? null : /^(?:[^@/\s]+@)?([^/:\s\\]{2,}):(?!\/\/)(.+)$/.exec(u);
  if (!full && !short) return null;
  const web = !!full && /^https?$/i.test(full[1]);
  let host = (full ? full[2] : short![1]).toLowerCase();
  let path = (full ? full[4] : short![2]).replace(/[?#].*$/, '').replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  if (host === 'ssh.github.com') host = 'github.com';
  if (host === 'altssh.bitbucket.org') host = 'bitbucket.org';
  if (host === 'altssh.gitlab.com') host = 'gitlab.com';
  if (host === 'ssh.dev.azure.com') {
    const [, org, project, name] = /^v3\/([^/]+)\/([^/]+)\/(.+)$/.exec(path) ?? [];
    if (!name) return null;
    host = 'dev.azure.com';
    path = `${org}/${project}/_git/${name}`;
  }
  const site = SITES.find((s) => s.match.test(host));
  if (!site || !path.includes('/')) return null;
  if (!host.includes('.') && !web) {
    if (!site.domain) return null;
    host = site.domain;
  }
  // 自建服务可能只开了 http 或非标准端口；ssh 的端口与网页无关。
  const encode = (p: string) => p.split('/').map((x) => encodeURIComponent(safeDecode(x))).join('/');
  const base = `${web ? full![1].toLowerCase() : 'https'}://${host}${web && full![3] ? `:${full![3]}` : ''}/${encode(path)}`;
  return {
    site: site.name,
    path,
    commit: (h) => base + site.commit(h),
    file: (f) => base + site.file({ rev: encodeURIComponent(f.rev), path: f.path.split('/').map(encodeURIComponent).join('/'), directory: !!f.directory, lines: f.lines && [f.lines[0] + 1, Math.max(f.lines[0] + 1, f.lines[1])] }),
  };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function hostedRepos(root: Root): HostedRepo[] {
  const seen = new Set<string>();
  // origin 在前，其余按配置顺序。
  const remotes = [...(getRepo(root)?.remotes ?? [])].sort((a, b) => Number(b.name === 'origin') - Number(a.name === 'origin'));
  return remotes.flatMap((r) => {
    const h = parseHosted(r.url);
    if (!h || seen.has(h.commit(''))) return [];
    seen.add(h.commit(''));
    return [h];
  });
}

/** 一个托管仓库时为单项，多个时为子菜单；没有则不显示。 */
function entry(root: Root, link: (h: HostedRepo) => string | Promise<string>, disabled = false): MenuEntry {
  const list = hostedRepos(root);
  if (!list.length) return false;
  const open = (h: HostedRepo) => async () => {
    try {
      await openExternal(await link(h));
    } catch (e) {
      notifyError(tr('Open in Browser', '在浏览器中打开'), e);
    }
  };
  const sites = new Set(list.map((h) => h.site));
  const text = sites.size === 1 ? tr(`Open on ${list[0].site}`, `在 ${list[0].site} 上打开`) : tr('Open in Browser', '在浏览器中打开');
  if (list.length === 1) return { text, disabled, run: open(list[0]) };
  return { text, disabled, submenu: list.map((h) => ({ text: sites.size > 1 ? `${h.site}: ${h.path}` : h.path, run: open(h) })) };
}

export const openCommitOnHosting = (root: Root, hash: Hash | undefined): MenuEntry => entry(root, (h) => h.commit(hash!), !hash);

/** rev 缺省时取最近一次改动该文件的提交：它比 HEAD 更可能已经推送。 */
export const openFileOnHosting = (f: FileId & { isDirectory?: boolean }, opts: { rev?: string; path?: RepoPath; lines?: LineRange; disabled?: boolean }): MenuEntry =>
  entry(
    f.root,
    async (h) => {
      const path = opts.path ?? f.path;
      let rev = opts.rev;
      if (!rev) {
        const r = await rpc('history.open', { root: f.root, path, isDirectory: !!f.isDirectory });
        void rpc('history.close', { historyId: r.historyId }).catch(() => {});
        rev = r.revisions[0]?.hash ?? getRepo(f.root)?.head ?? 'HEAD';
      }
      return h.file({ rev, path, directory: f.isDirectory, lines: opts.lines });
    },
    opts.disabled,
  );

/** 工具栏上的同一入口。 */
export function commitHostingButton(root: Root, hash: Hash | undefined): ToolbarItem {
  const e = openCommitOnHosting(root, hash);
  if (!e || typeof e === 'string') return false;
  if ('submenu' in e) return { icon: 'externalLink', text: e.text, disabled: e.disabled, menu: () => e.submenu as MenuEntry[] };
  return 'run' in e && { icon: 'externalLink', text: e.text, disabled: e.disabled, run: () => void e.run() };
}
