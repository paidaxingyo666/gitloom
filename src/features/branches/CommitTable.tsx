/** 只含主题、作者、日期的提交列表，用于比较分支与未合并提交。 */
import { useMemo } from 'react';
import type { ReactNode } from 'react';
import type { LogCommit } from '@/api/contract';
import { authorText, formatDate, formatTime, prettyDateTime } from '@/features/log/format';
import { tr } from '@/i18n';
import { usePersisted } from '@/ui';
import { VirtualTable } from '@/ui/list';
import type { Column, RowSelection, RowSource } from '@/ui/list';
import type { ColumnState } from '@/ui/list';

export interface CommitTableProps {
  source: RowSource<LogCommit> | readonly LogCommit[];
  selection?: RowSelection;
  onSelectionChange?: (s: RowSelection) => void;
  onActivate?: (index: number) => void;
  onContextMenu?: (e: { x: number; y: number; row: number | null }) => void;
  empty?: ReactNode;
  label: string;
  /** 列宽的持久化键。 */
  storageKey: string;
}

export function CommitTable(p: CommitTableProps) {
  const [columns, setColumns] = usePersisted<ColumnState>(p.storageKey, {});
  const defs = useMemo<Column<LogCommit>[]>(
    () => [
      { id: 'subject', title: tr('Subject', '主题'), flex: true, minWidth: 120, render: (c) => <span className="ellipsis">{c.subject || tr('<no commit message>', '<无提交消息>')}</span>, text: (c) => c.subject },
      { id: 'author', title: tr('Author', '作者'), width: 130, render: (c) => <span className="ellipsis">{authorText(c)}</span>, text: authorText },
      { id: 'date', title: tr('Date', '日期'), width: 150, render: (c) => <span className="ellipsis">{prettyDateTime(c.commitTime)}</span>, text: (c) => `${formatDate(c.commitTime)} ${formatTime(c.commitTime)}` },
      { id: 'hash', title: tr('Hash', '哈希'), width: 80, render: (c) => <span className="ellipsis br-gray">{c.hash.slice(0, 8)}</span>, text: (c) => c.hash },
    ],
    [],
  );
  return (
    <VirtualTable<LogCommit>
      source={p.source}
      columns={defs}
      columnState={columns}
      onColumnStateChange={setColumns}
      header="invisible"
      selection={p.selection}
      onSelectionChange={p.onSelectionChange}
      onActivate={p.onActivate}
      onContextMenu={p.onContextMenu}
      empty={p.empty}
      ariaLabel={p.label}
    />
  );
}
