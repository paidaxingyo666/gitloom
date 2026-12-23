/** 登记文件窗口、文件标签、历史、注解与比较。 */
import { tr } from '@/i18n';
import { registerActions } from '@/actions/registry';
import { registerSlot } from '@/app/slots';
import { currentFile } from '@/app/actions/git';
import { provide, services } from '@/services';
import type { Services } from '@/services';
import { activateToolWindow, openGitTab } from '@/state/layout';
import { getRepo } from '@/state/project';
import { FileHistoryTab, historyActions } from './FileHistoryTab';
import { FilesView, browseRevision, selectOpenedFile } from './FilesView';
import { diffAction, openSelectionHistory } from './SelectionHistoryDialog';
import { compareWithBranch, compareWithRevision } from './compare';
import { saveAllDocuments } from './fileDocument';
import { registerFileActions } from './fileMenu';
import { fileName } from './format';
import { annotate, closeOrphanTabs, openFile } from './open';
import { trackFocus } from './target';

/** 目录走普通日志（不跟踪重命名），文件走专门的历史标签。 */
const openFileHistory: Services['openFileHistory'] = (file, opts = {}) => {
  if (opts.isDirectory || !file.path) return services.openLogTab({ roots: [file.root], paths: file.path ? [{ root: file.root, path: file.path, isDirectory: true }] : undefined, branches: opts.startRev ? [opts.startRev] : undefined });
  const start = opts.startRev && opts.startRev !== getRepo(file.root)?.head ? opts.startRev : undefined;
  const id = `history:${file.root}:${file.path}${start ? `@${start}` : ''}`;
  openGitTab({
    id,
    title: tr(`History: ${fileName(file.path)}`, `历史：${fileName(file.path)}`) + (start ? ` (${/^[0-9a-f]{40}/.test(start) ? start.slice(0, 8) : start})` : ''),
    component: FileHistoryTab,
    props: { tabId: id, file: { root: file.root, path: file.path }, startRev: start },
    closable: true,
  });
};

registerSlot('filesToolWindow', FilesView);
provide({ openFile, openFileHistory, openSelectionHistory, annotate, browseRevision, compareWithRevision, compareWithBranch });
registerFileActions();
registerActions(...historyActions(() => null), diffAction());
registerActions({
  id: 'files.selectOpened',
  text: () => tr('Select Opened File', '选择打开的文件'),
  icon: 'locate',
  shortcut: { mac: 'Alt+F1', win: 'Alt+F1' },
  isEnabled: () => !!currentFile(),
  run: () => {
    const f = currentFile();
    if (!f) return;
    activateToolWindow('files');
    void selectOpenedFile(f);
  },
});
trackFocus();
closeOrphanTabs();
// 与 IDEA 相同：切到别的程序时保存，外部工具才能看到最新内容。
window.addEventListener('blur', saveAllDocuments);
