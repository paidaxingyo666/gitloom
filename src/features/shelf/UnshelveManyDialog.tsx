/** 同时取消多份搁置：只选择目标变更列表。 */
import { useState } from 'react';
import { changelistsOn } from '@/features/commit/common';
import { tr } from '@/i18n';
import { openDialog, type DialogProps } from '@/state/dialogs';
import { notifyError } from '@/state/notifications';
import { Checkbox, Dialog } from '@/ui';
import { ChangelistChooser, initialTarget, resolveTarget, type TargetList } from './ChangelistChooser';
import { removeApplied, setRemoveApplied, shelfName, unshelveAll, type ShelfSelection } from './shelfOps';

export const removeAppliedText = () => tr('Remove successfully applied files from the shelf', '从搁置中移除成功应用的文件');

function UnshelveManyDialog({ sel, close }: DialogProps<{ target: TargetList; remove: boolean }> & { sel: readonly ShelfSelection[] }) {
  const [target, setTarget] = useState(() => initialTarget());
  const [remove, setRemove] = useState(removeApplied);
  const lists = changelistsOn();
  return (
    <Dialog
      title={tr('Unshelve Changes to Changelist', '取消搁置更改到变更列表')}
      sizeKey="shelf.unshelveMany"
      width={520}
      height={290}
      minHeight={270}
      okText={tr('Unshelve Changes', '取消搁置更改')}
      okDisabled={lists && !target.name.trim()}
      onOk={() => close({ target, remove })}
    >
      <div className="shelf-dialog" style={{ gap: 10 }}>
        <div className="secondary">{sel.map((s) => shelfName(s.list)).slice(0, 5).join(', ') + (sel.length > 5 ? '…' : '')}</div>
        {lists && <ChangelistChooser value={target} onChange={setTarget} autoFocus />}
        <Checkbox checked={remove} onChange={setRemove}>{removeAppliedText()}</Checkbox>
      </div>
    </Dialog>
  );
}

export async function unshelveMany(sel: readonly ShelfSelection[]): Promise<void> {
  const r = await openDialog(UnshelveManyDialog, { sel });
  if (!r) return;
  setRemoveApplied(r.remove);
  try {
    await unshelveAll(sel, r.remove, changelistsOn() ? await resolveTarget(r.target) : undefined);
  } catch (e) {
    notifyError(tr('Unshelve Changes', '取消搁置更改'), e);
  }
}
