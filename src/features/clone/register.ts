import { provide } from '@/services';
import { openDialog } from '@/state/dialogs';
import { CloneDialog } from './CloneDialog';
import { startClone } from './clones';

provide({
  async openCloneDialog() {
    const r = await openDialog(CloneDialog, {});
    // 对话框随即关闭，克隆作为后台任务进行。
    if (r) void startClone(r);
  },
});
