import { registerSlot } from '@/app/slots';
import { provide } from '@/services';
import { CommitToolWindow } from './CommitToolWindow';
import { registerCommitActions } from './actions';
import { initAmend } from './amend';
import { chooseChangelist } from './changelists';
import { initFlow } from './commitFlow';
import { addToIgnore } from './files';
import { includedItems, initInclusion } from './inclusion';
import { initMessage } from './message';
import { openCommit } from './openCommit';
import { initOptions } from './options';
import { rollback } from './RollbackDialog';
import { initStage } from './stage/store';
import { initTempLists } from './tempLists';

registerSlot('commitToolWindow', CommitToolWindow);
provide({
  openCommit: (o) => void openCommit(o),
  includedItems,
  rollback,
  chooseChangelist: (title, name) => chooseChangelist(title, name),
  addToIgnore: (files) => void addToIgnore(files),
});
registerCommitActions();
// 勾选须先于消息更新：当前列表由勾选推出。
initInclusion();
initMessage();
initOptions();
initAmend();
initStage();
initFlow();
initTempLists();
