import { registerActions } from '@/actions/registry';
import { registerSlot } from '@/app/slots';
import { provide } from '@/services';
import { filterLogByBranch, openTab, registerLogActions, showInLog } from './actions';
import { changeActions, showCommitDiff } from './ChangesPanel';
import { registerCommitActions } from './commitActions';
import { LogTab } from './LogView';
import { initLogTabs, setTabComponent } from './tabs';

setTabComponent(LogTab);
registerSlot('logTab', LogTab);
provide({ openLogTab: openTab, showInLog, filterLogByBranch, showCommitDiff: (root, hash, path) => void showCommitDiff(root, hash, path) });
registerLogActions();
registerCommitActions();
registerActions(...changeActions(() => null));
initLogTabs();
