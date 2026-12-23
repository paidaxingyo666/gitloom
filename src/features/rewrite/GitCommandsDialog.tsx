/** `View Git Commands`：将写入 git-rebase-todo 的内容，只读。 */
import { useMemo } from 'react';
import type { Hash, RebaseEntry } from '@/api/contract';
import { tr } from '@/i18n';
import type { DialogProps } from '@/state/dialogs';
import { Dialog } from '@/ui';
import { VirtualTable } from '@/ui/list';
import type { Column } from '@/ui/list';

export function GitCommandsDialog({ entries, subjectOf, close }: { entries: RebaseEntry[]; subjectOf: (h: Hash) => string } & DialogProps<void>) {
  const columns = useMemo<Column<RebaseEntry>[]>(
    () => [
      { id: 'action', title: tr('Action', '操作'), width: 90, render: (e) => e.action, text: (e) => e.action },
      { id: 'hash', title: tr('Hash', '哈希'), width: 90, render: (e) => <span className="mono">{e.hash.slice(0, 8)}</span>, text: (e) => e.hash.slice(0, 8) },
      { id: 'subject', title: tr('Subject', '主题'), width: 400, flex: true, render: (e) => subjectOf(e.hash), text: (e) => subjectOf(e.hash) },
    ],
    [subjectOf],
  );
  return (
    <Dialog title={tr('Git Commands', 'Git 命令')} width={600} height={400} sizeKey="rewrite.gitCommands" noPadding cancelText={null} onOk={() => close()}>
      <VirtualTable source={entries} columns={columns} autoFocus />
    </Dialog>
  );
}
