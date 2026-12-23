/** Git 远程：列表、增删改与连通性检查。 */
import { useMemo, useState } from 'react';
import { rpc, toRpcError } from '@/api/client';
import type { Remote, RepoInfo, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { openDialog } from '@/state/dialogs';
import type { DialogProps } from '@/state/dialogs';
import { notifyError } from '@/state/notifications';
import { getRepo, reloadRepos, useProject } from '@/state/project';
import { cancelTask, runTask } from '@/state/tasks';
import { Checkbox, Dialog, Spinner, TextField, Toolbar, confirm, messageBox } from '@/ui';
import { VirtualTable, emptySelection, firstSelected, selectRow } from '@/ui/list';
import type { Column } from '@/ui/list';
import './branches.css';
import { focusField } from './focusField';

const inRepo = (root: Root) => (useProject.getState().repos.length > 1 ? tr(` in ${getRepo(root)?.name ?? root}`, `（${getRepo(root)?.name ?? root}）`) : '');
const failed = (message: string, root: Root, e: unknown) => {
  const err = toRpcError(e);
  return err.canceled ? undefined : messageBox({ type: 'error', title: tr('Git Remotes', 'Git 远程'), message: `${message}${inRepo(root)}:\n${err.message}` });
};

/** 远程名须能作为引用的一段。 */
export function remoteNameError(name: string, taken: string[]): string | null {
  if (!name) return tr('Remote name cannot be empty', '远程名称不能为空');
  // eslint-disable-next-line no-control-regex
  if (/[\s~^:?*[\\\u0000-\u001f\u007f]|\.\.|@\{|\/\/|^[-./]|[./]$|\/\.|\.lock(\/|$)/.test(name)) return tr('Remote name contains illegal characters', '远程名称包含非法字符');
  if (taken.includes(name)) return tr(`Remote name '${name}' is already used`, `远程名称“${name}”已被使用`);
  return null;
}

interface DefineProps {
  repo: RepoInfo;
  remote?: Remote;
}

function DefineRemoteDialog({ repo, remote, close }: DefineProps & DialogProps<true>) {
  const names = repo.remotes.map((r) => r.name);
  const [name, setName] = useState(remote?.name ?? (names.includes('origin') ? '' : 'origin'));
  const [url, setUrl] = useState(remote?.url ?? '');
  const [fetchIt, setFetchIt] = useState(true);
  const [nameError, setNameError] = useState<string | null>(null);
  /** force：上次检查未通过，再次确定时直接保存。 */
  const [urlError, setUrlError] = useState<{ text: string; force: boolean } | null>(null);
  const [checking, setChecking] = useState<string | null>(null);
  const multi = useProject((s) => s.repos.length > 1);

  const save = async (n: string, u: string) => {
    try {
      if (!remote) await runTask(tr('Adding remote…', '正在添加远程…'), (taskId) => rpc('remote.add', { root: repo.root, name: n, url: u, taskId }));
      else if (n !== remote.name || u !== remote.url) await runTask(tr('Changing remote…', '正在更改远程…'), (taskId) => rpc('remote.edit', { root: repo.root, oldName: remote.name, name: n, url: u, taskId }));
    } catch (e) {
      await failed(remote ? tr(`Cannot change remote ${remote.name} to ${n} '${u}'`, `无法将远程 ${remote.name} 更改为 ${n} “${u}”`) : tr(`Cannot add remote ${n} '${u}'`, `无法添加远程 ${n} “${u}”`), repo.root, e);
      return;
    }
    close(true);
    await reloadRepos();
    if (!fetchIt) return;
    const title = tr(`Could not fetch ${n}`, `无法获取 ${n}`);
    try {
      const r = await runTask(tr(`Fetching ${n}…`, `正在获取 ${n}…`), (taskId) => rpc('sync.fetch', { roots: [repo.root], remote: n, taskId }));
      if (r.errors.length) notifyError(title, new Error(r.errors.map((x) => x.message).join('\n')));
    } catch (e) {
      notifyError(title, e);
    }
  };

  const reject = (text: string) => {
    setUrlError({ text, force: true });
    focusField('br-remote-url');
  };

  const ok = async () => {
    if (checking) return;
    const n = name.trim();
    const u = url.trim();
    const bad = remoteNameError(n, names.filter((x) => x !== remote?.name));
    setNameError(bad);
    if (!u) setUrlError({ text: tr('Remote URL cannot be empty', '远程 URL 不能为空'), force: false });
    if (bad || !u) return focusField(bad ? 'br-remote-name' : 'br-remote-url');
    if (!urlError?.force && u !== remote?.url) {
      try {
        const r = await runTask(tr('Checking URL…', '正在检查 URL…'), (taskId) => {
          setChecking(taskId);
          return rpc('remote.check', { root: repo.root, url: u, taskId });
        });
        if (!r.ok) return reject(r.error?.trim() || tr('Remote URL test failed', '远程 URL 测试失败'));
      } catch (e) {
        const err = toRpcError(e);
        return err.canceled ? undefined : reject(err.message);
      } finally {
        setChecking(null);
      }
    }
    await save(n, u);
  };

  return (
    <Dialog
      title={multi ? tr(`Define Remote in ${repo.name}`, `定义远程（${repo.name}）`) : tr('Define Remote', '定义远程')}
      width={520}
      okDisabled={!!checking}
      onOk={() => void ok()}
      onCancel={() => (checking ? cancelTask(checking) : close())}
    >
      <div className="br-grid">
        <label htmlFor="br-remote-name">{tr('Name:', '名称:')}</label>
        <TextField id="br-remote-name" value={name} disabled={!!checking} onChange={(v) => { setName(v); setNameError(null); }} error={nameError} autoFocus={!!remote} selectOnFocus />
        <label htmlFor="br-remote-url">URL:</label>
        <TextField id="br-remote-url" value={url} disabled={!!checking} onChange={(v) => { setUrl(v); setUrlError(null); }} error={urlError && <span className="br-prewrap">{urlError.text}</span>} autoFocus={!remote} suffix={checking && <Spinner />} />
        <div className="br-wide">
          <Checkbox checked={fetchIt} disabled={!!checking} onChange={setFetchIt}>{tr('Fetch remote', '获取远程')}</Checkbox>
          {urlError?.force && <div className="br-gray br-gap">{tr('Press OK again to save the remote anyway.', '再次点击“确定”可直接保存该远程。')}</div>}
        </div>
      </div>
    </Dialog>
  );
}

export const defineRemote = async (repo: RepoInfo, remote?: Remote) => !!(await openDialog(DefineRemoteDialog, { repo, remote }));

export async function removeRemote(root: Root, remote: Remote): Promise<boolean> {
  const ok = await confirm({
    title: tr('Remove Remote', '移除远程'),
    message: tr(`Remove remote ${remote.name} '${remote.url}'?`, `移除远程 ${remote.name} “${remote.url}”？`),
    okText: tr('Yes', '是'),
    cancelText: tr('No', '否'),
  });
  if (!ok) return false;
  try {
    await runTask(tr('Removing remote…', '正在移除远程…'), () => rpc('remote.remove', { root, name: remote.name }), { cancellable: false });
    await reloadRepos();
    return true;
  } catch (e) {
    await failed(tr(`Cannot remove remote ${remote.name}`, `无法移除远程 ${remote.name}`), root, e);
    return false;
  }
}

interface Row {
  repo: RepoInfo;
  /** 缺省为仓库分组行。 */
  remote?: Remote;
}

/** origin 永远排第一，其余按名称。 */
export const sortRemotes = (list: Remote[]) => [...list].sort((a, b) => Number(b.name === 'origin') - Number(a.name === 'origin') || a.name.localeCompare(b.name));

function RemotesDialog({ root, close }: { root?: Root } & DialogProps<void>) {
  const repos = useProject((s) => s.repos);
  const multi = repos.length > 1;
  const rows = useMemo<Row[]>(() => repos.flatMap((repo) => [...(multi ? [{ repo }] : []), ...sortRemotes(repo.remotes).map((remote) => ({ repo, remote }))]), [repos, multi]);
  const [selection, setSelection] = useState(() => {
    const i = rows.findIndex((r) => r.repo.root === root && (r.remote || multi));
    return i >= 0 ? selectRow(i) : rows.length ? selectRow(0) : emptySelection;
  });
  const current = rows[firstSelected(selection)] as Row | undefined;
  const columns = useMemo<Column<Row>[]>(
    () => [
      { id: 'name', title: tr('Name', '名称'), width: 170, render: (r) => (r.remote ? <span className={multi ? 'br-remote-indent' : undefined}>{r.remote.name}</span> : <b>{r.repo.name}</b>), text: (r) => r.remote?.name ?? r.repo.name },
      { id: 'url', title: 'URL', flex: true, render: (r) => <span className="ellipsis">{r.remote?.url ?? ''}</span>, text: (r) => r.remote?.url ?? '' },
    ],
    [multi],
  );
  const add = () => {
    const repo = current?.repo ?? repos[0];
    if (repo) void defineRemote(repo);
  };
  const edit = (r = current) => r?.remote && void defineRemote(r.repo, r.remote);
  const remove = () => current?.remote && void removeRemote(current.repo.root, current.remote);
  return (
    <Dialog title={tr('Git Remotes', 'Git 远程')} width={600} height={340} sizeKey="branches.remotes" cancelText={null} onOk={() => close()} context="remotes">
      <div className="br-box br-grow br-tool">
        <Toolbar
          label={tr('Remotes', '远程')}
          items={[
            { icon: 'add', text: tr('Add', '添加'), run: add },
            { icon: 'remove', text: tr('Remove', '移除'), disabled: !current?.remote, run: remove },
            { icon: 'edit', text: tr('Edit', '编辑'), disabled: !current?.remote, run: () => edit() },
          ]}
        />
        <VirtualTable<Row>
          source={rows}
          columns={columns}
          multi={false}
          autoFocus
          selection={selection}
          onSelectionChange={setSelection}
          onActivate={(i) => edit(rows[i])}
          onKeyDown={(e) => {
            if (e.key === 'Delete' || e.key === 'Backspace') remove();
            else if (e.key === 'Insert') add();
          }}
          ariaLabel={tr('Git Remotes', 'Git 远程')}
          empty={tr('No remotes', '没有远程')}
        />
      </div>
    </Dialog>
  );
}

export const manageRemotes = async (root?: Root) => void (await openDialog(RemotesDialog, { root }));
