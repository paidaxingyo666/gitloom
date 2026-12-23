/** 差异预览。对话框内看差异也用它：编辑区的标签会被模态对话框盖住。 */
import { tr } from '@/i18n';
import type { DiffRequest } from '@/services';
import { openDialog, type DialogProps } from '@/state/dialogs';
import { Dialog } from '@/ui';
import { DiffPreview } from '../diff/DiffPreview';

export function Preview({ request, emptyText }: { request: DiffRequest | null; emptyText?: string }) {
  return (
    <div className="shelf-preview">
      <DiffPreview request={request} emptyText={emptyText} compact />
    </div>
  );
}

function DiffDialog({ request, close }: DialogProps<void> & { request: DiffRequest }) {
  return (
    <Dialog title={request.title} sizeKey="shelf.diff" width={1000} height={680} minWidth={500} minHeight={300} noPadding cancelText={tr('Close', '关闭')} onCancel={() => close()}>
      <Preview request={request} />
    </Dialog>
  );
}
export const openDiffDialog = (request: DiffRequest) => openDialog(DiffDialog, { request });
