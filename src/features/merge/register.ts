import { provide } from '@/services';
import { openDialog } from '@/state/dialogs';
import { tr } from '@/i18n';
import './controller';
import './merge.css';
import { resolveConflicts } from './resolve';
import { mergePatchConflicts } from './patch';
import { MergeDialog } from './MergeDialog';

provide({
  async openMerge(r) {
    const result = await openDialog(MergeDialog, {
      title: r.title,
      fileName: r.fileName,
      titles: { left: r.leftTitle, center: r.centerTitle || tr('Result', '结果'), right: r.rightTitle },
      content: { kind: 'text', left: r.left, base: r.base, right: r.right },
      onApply: r.onApply,
      onAccept: (side) => r.onApply(r[side]),
    });
    return result ?? 'aborted';
  },
  resolveConflicts,
  resolvePatchConflicts: mergePatchConflicts,
});
