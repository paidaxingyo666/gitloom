/** 外壳对其他功能提供的服务。 */
import { rpc } from '@/api/client';
import { tr } from '@/i18n';
import { provide } from '@/services';
import { notifyError } from '@/state/notifications';
import { writeClipboard } from './editing';
import { joinPath } from './paths';
import { initRepository, openProjectDialog } from './projects';

export function provideShellServices() {
  provide({
    initRepository,
    openProjectDialog,
    copyToClipboard: writeClipboard,
    editSource({ root, path }, line) {
      rpc('app.openInEditor', { path: joinPath(root, path), line }).catch((e) => notifyError(tr('Cannot Open File', '无法打开文件'), e));
    },
  });
}
