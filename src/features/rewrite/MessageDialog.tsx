/** 编辑提交消息的对话框：改写、压缩、提取改动共用。 */
import { useState } from 'react';
import { tr } from '@/i18n';
import type { DialogProps } from '@/state/dialogs';
import { Dialog } from '@/ui';
import { CommitMessageEditor } from '@/ui/editor';

export function MessageDialog(p: { title: string; label: string; message: string; /** 与原文相同时没有可做的事。 */ sameIsNoop?: boolean } & DialogProps<string>) {
  const [text, setText] = useState(p.message);
  const empty = !text.trim();
  const ok = () => !empty && p.close(p.sameIsNoop && text === p.message ? undefined : text);
  return (
    <Dialog title={p.title} width={600} height={340} minWidth={360} minHeight={200} sizeKey="rewrite.message" onOk={ok} okDisabled={empty} okTooltip={empty ? tr('Commit message is empty', '提交消息为空') : undefined}>
      <div className="rewrite-message">
        <div className="ellipsis">{p.label}</div>
        <CommitMessageEditor value={text} onChange={setText} autoFocus ariaLabel={p.label} className="rewrite-message-editor" />
      </div>
    </Dialog>
  );
}
