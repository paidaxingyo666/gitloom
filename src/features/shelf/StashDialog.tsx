/** “Stash Changes…” 对话框。 */
import { useState } from 'react';
import { rpc } from '@/api/client';
import type { Root } from '@/api/contract';
import { tr } from '@/i18n';
import { openDialog, type DialogProps } from '@/state/dialogs';
import { activeRepo, useProject } from '@/state/project';
import { useSettings } from '@/state/settings';
import { Checkbox, Dialog, Select } from '@/ui';
import { CommitMessageEditor } from '@/ui/editor';
import { pushStash } from './stashOps';
import { projectId } from './store';
import './shelf.css';

interface Result {
  root: Root;
  message: string;
  keepIndex: boolean;
}

function StashDialog({ initial, close }: DialogProps<Result> & { initial: Root }) {
  const repos = useProject((s) => s.repos);
  const [root, setRoot] = useState(initial);
  const [message, setMessage] = useState('');
  const [keepIndex, setKeepIndex] = useState(false);
  const margin = useSettings((s) => s.commit.bodyLimit);
  const branch = repos.find((r) => r.root === root)?.branch;
  const ok = () => close({ root, message: message.trim(), keepIndex });
  return (
    <Dialog title={tr('Stash', '贮藏')} sizeKey="stash.create" width={520} okText={tr('Create Stash', '创建贮藏')} onOk={ok}>
      <div className="shelf-form">
        <span>{tr('Git Root:', 'Git 根：')}</span>
        <Select value={root} onChange={setRoot} disabled={repos.length < 2} options={repos.map((r) => ({ value: r.root, label: r.name, trailing: r.branch ?? undefined }))} />
        <span>{tr('Current Branch:', '当前分支：')}</span>
        <span className="ellipsis">{branch ?? tr('(no branch)', '（无分支）')}</span>
        <span className="shelf-top">{tr('Message:', '消息：')}</span>
        <div className="shelf-message">
          <CommitMessageEditor value={message} onChange={setMessage} onSubmit={ok} margin={margin} showMargin={false} autoFocus placeholder="" ariaLabel={tr('Stash message', '贮藏消息')} />
        </div>
        <div className="shelf-indent">
          <Checkbox checked={keepIndex} onChange={setKeepIndex} comment={tr('If selected, all changes already added to the index are left intact', '选中后，已添加到索引的更改保持不变')}>
            {tr('Keep index', '保留索引')}
          </Checkbox>
        </div>
      </div>
    </Dialog>
  );
}

export async function openStashDialog(root?: Root): Promise<void> {
  const initial = root ?? activeRepo()?.root;
  if (!initial) return;
  const project = projectId();
  const r = await openDialog(StashDialog, { initial });
  if (!r) return;
  // 历史只是便利功能，保存失败不影响贮藏。
  if (r.message) await rpc('commit.saveMessage', { project, message: r.message }).catch(() => {});
  await pushStash([r.root], { message: r.message, keepIndex: r.keepIndex });
}
