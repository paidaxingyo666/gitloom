/** 选择目标变更列表：已有的，或输入新名称新建。嵌在对话框中使用。 */
import { useMemo, useState } from 'react';
import { rpc } from '@/api/client';
import type { Changelist } from '@/api/contract';
import { listTitle } from '@/features/commit/common';
import { tr } from '@/i18n';
import { reloadChanges, useChanges } from '@/state/changes';
import { Badge, Checkbox, ComboBox, TextArea } from '@/ui';
import { freeName } from './logic';
import { projectId } from './store';

export interface TargetList {
  name: string;
  comment: string;
  active: boolean;
}

const lists = (): Changelist[] => useChanges.getState().snapshot?.changelists ?? [];
const find = (name: string) => lists().find((l) => listTitle(l) === name.trim() || l.name === name.trim());

/** suggested 为空时选中活动列表，否则准备以该名称新建。 */
export function initialTarget(suggested?: string): TargetList {
  const active = lists().find((l) => l.active);
  if (suggested?.trim()) {
    const same = find(suggested);
    if (same) return { name: listTitle(same), comment: same.comment, active: same.active };
    return { name: freeName(suggested.trim(), lists().map(listTitle)), comment: '', active: false };
  }
  return { name: active ? listTitle(active) : '', comment: active?.comment ?? '', active: true };
}

/** 需要时新建，返回列表 id。 */
export async function resolveTarget(t: TargetList): Promise<string> {
  const project = projectId();
  const l = find(t.name);
  if (!l) return (await rpc('changes.createList', { project, name: t.name.trim(), comment: t.comment, active: t.active })).id;
  if (t.active && !l.active) {
    await rpc('changes.setActiveList', { project, id: l.id });
    await reloadChanges();
  }
  return l.id;
}

export function ChangelistChooser({ value, onChange, autoFocus }: { value: TargetList; onChange: (t: TargetList) => void; autoFocus?: boolean }) {
  const all = useChanges((s) => s.snapshot?.changelists);
  const [draft, setDraft] = useState({ comment: '', active: false });
  const existing = find(value.name);
  const options = useMemo(() => [...(all ?? [])].sort((a, b) => Number(b.active) - Number(a.active) || listTitle(a).localeCompare(listTitle(b))).map((l) => ({ value: listTitle(l), icon: 'changelist', bold: l.active })), [all]);
  const setName = (name: string) => {
    const l = find(name);
    // 在已有列表与新名称之间来回切换时，保留用户为新列表写的内容。
    if (!existing) setDraft({ comment: value.comment, active: value.active });
    if (l) onChange({ name, comment: l.comment, active: l.active });
    else onChange({ name, ...(existing ? draft : { comment: value.comment, active: value.active }) });
  };
  return (
    <div className="shelf-chooser">
      <label>{tr('Changelist:', '变更列表：')}</label>
      <div className="shelf-name">
        <ComboBox value={value.name} onChange={setName} options={options} autoFocus={autoFocus} selectOnFocus error={value.name.trim() ? undefined : tr('Changelist name cannot be empty', '变更列表名称不能为空')} />
        {!existing && value.name.trim() && <Badge color="green">{tr('New', '新')}</Badge>}
      </div>
      <label className="shelf-top">{tr('Comment:', '注释：')}</label>
      <TextArea value={value.comment} onChange={(comment) => onChange({ ...value, comment })} rows={2} disabled={!!existing} />
      <Checkbox checked={value.active} disabled={existing?.active} onChange={(active) => onChange({ ...value, active })}>
        {tr('Set active', '设为活动列表')}
      </Checkbox>
    </div>
  );
}
