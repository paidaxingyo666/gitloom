/** 在 Push 对话框中为仓库新增远程。 */
import { useState } from 'react';
import { rpc, toRpcError } from '@/api/client';
import type { Root } from '@/api/contract';
import { tr } from '@/i18n';
import { openDialog } from '@/state/dialogs';
import type { DialogProps } from '@/state/dialogs';
import { reloadRepos } from '@/state/project';
import { cancelTask, runTask } from '@/state/tasks';
import { Dialog, messageBox, Spinner, TextField } from '@/ui';
import { reposOf } from '../common';
import '../sync.css';

/** 远程名须能作为引用路径的一段，规则同 git check-ref-format。 */
export function remoteNameError(name: string, existing: string[]): string | null {
  const n = name.trim();
  if (!n) return tr('Remote name cannot be empty', '远程名称不能为空');
  // eslint-disable-next-line no-control-regex
  if (/[\s~^:?*[\\\x00-\x1f\x7f]|\.\.|@\{|\/\/|^[-./]|[./]$|\.lock($|\/)|\/\./.test(n)) return tr('Remote name contains illegal characters', '远程名称包含非法字符');
  if (existing.includes(n)) return tr(`Remote name '${n}' is already used`, `远程名称“${n}”已被使用`);
  return null;
}

function DefineRemoteDialog({ close, root }: DialogProps<string> & { root: Root }) {
  const existing = reposOf([root])[0]?.remotes.map((r) => r.name) ?? [];
  const [name, setName] = useState(existing.includes('origin') ? '' : 'origin');
  const [url, setUrl] = useState('');
  const [tried, setTried] = useState(false);
  const [task, setTask] = useState<string | null>(null);
  const nameError = remoteNameError(name, existing);
  const urlError = url.trim() ? null : tr('Remote URL cannot be empty', '远程 URL 不能为空');

  const add = async () => {
    setTried(true);
    if (nameError || urlError || task) return;
    try {
      await runTask(tr('Adding Remote…', '正在添加远程…'), (taskId) => {
        setTask(taskId);
        return rpc('remote.add', { root, name: name.trim(), url: url.trim(), taskId });
      });
      await reloadRepos();
      close(name.trim());
    } catch (e) {
      setTask(null);
      const err = toRpcError(e);
      if (!err.canceled) await messageBox({ title: tr('Add Remote', '添加远程'), message: tr(`Could not add remote: ${err.message}`, `无法添加远程：${err.message}`), type: 'error' });
    }
  };

  return (
    <Dialog title={tr('Define Remote', '定义远程')} width={480} onOk={() => void add()} busy={!!task} onCancel={() => (task ? cancelTask(task) : close())} footerLeft={task && <><Spinner /> {tr('Adding Remote…', '正在添加远程…')}</>}>
      <div className="sync-form">
        <label htmlFor="push-remote-name">{tr('Name:', '名称：')}</label>
        <TextField id="push-remote-name" value={name} onChange={setName} error={((tried || name) && nameError) || undefined} />
        <label htmlFor="push-remote-url">{tr('URL:', 'URL：')}</label>
        <TextField id="push-remote-url" value={url} onChange={setUrl} error={(tried && urlError) || undefined} autoFocus />
      </div>
    </Dialog>
  );
}

/** 返回新远程的名称；取消返回 undefined。 */
export const defineRemote = (root: Root) => openDialog(DefineRemoteDialog, { root });
