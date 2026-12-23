import { provide } from '@/services';
import { openDialog } from '@/state/dialogs';
import { getSettings } from '@/state/settings';
import { resetDraft } from './draft';
import { SettingsDialog, initialPage, useSettingsView } from './SettingsDialog';

let open = false;

provide({
  async openSettings(page) {
    if (page) useSettingsView.setState({ page, query: '' });
    // 已经打开时只切换页面。
    if (open) return;
    open = true;
    try {
      resetDraft();
      useSettingsView.setState({ page: initialPage(page, getSettings().ui), query: '' });
      await openDialog(SettingsDialog, {});
    } finally {
      open = false;
    }
  },
});
