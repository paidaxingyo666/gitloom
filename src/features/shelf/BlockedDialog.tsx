/** 应用贮藏会覆盖的本地更改：可在此回滚，但从不替用户覆盖（LocalChangesWouldBeOverwrittenHelper）。 */
import { useMemo } from 'react';
import type { FileId } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { tr } from '@/i18n';
import { services } from '@/services';
import { fileKey, useChanges } from '@/state/changes';
import type { DialogProps } from '@/state/dialogs';
import { notifyError } from '@/state/notifications';
import { Dialog, Toolbar } from '@/ui';
import { ChangesTree, type ChangeItem, useChangesTree, useSelectedItems } from '@/ui/changes';
import './shelf.css';

export const blockedText = () => tr('Your local changes will be overwritten by merge.\nCommit, stash, or revert them to proceed.', '你的本地更改将被合并覆盖。\n请先提交、贮藏或还原它们，再继续。');

export function BlockedDialog({ files, close }: { files: readonly FileId[] } & DialogProps<void>) {
  const snapshot = useChanges((s) => s.snapshot);
  const tree = useChangesTree();
  const selected = useSelectedItems(tree);
  const items = useMemo(() => {
    const paths = new Set(files.map(fileKey));
    const all = snapshot?.changelists.flatMap((l): ChangeItem[] => l.changes) ?? [];
    return [...new Map(all.filter((c) => paths.has(fileKey(c)) || (c.oldPath && paths.has(fileKey({ root: c.root, path: c.oldPath })))).map((c) => [fileKey(c), c])).values()];
  }, [files, snapshot]);
  const rollback = () => services.rollback(selected.map(({ root, path, oldPath }) => ({ root, path, ...(oldPath ? { oldPath } : null) }))).catch((e) => notifyError(tr('Rollback failed', '回滚失败'), e));
  return (
    <Dialog title={tr('Local Changes Prevent from Unstash', '本地更改阻止取消贮藏')} sizeKey="shelf.blocked" width={520} height={360} minWidth={360} minHeight={220} onOk={() => close()} cancelText={null} onCancel={() => close()}>
      <div className="shelf-dialog" style={{ gap: 6 }}>
        <div className="selectable" style={{ whiteSpace: 'pre-line' }}>{blockedText()}</div>
        <Toolbar label={tr('Changes', '更改')} items={[{ icon: 'rollback', text: tr('Rollback…', '还原…'), disabled: !selected.length || !hasService('rollback'), run: rollback }]} />
        <div className="shelf-boxed">
          <ChangesTree controller={tree} items={items} ariaLabel={tr('Changed files', '更改的文件')} empty={tr('No changes', '没有更改')} autoFocus />
        </div>
      </div>
    </Dialog>
  );
}
