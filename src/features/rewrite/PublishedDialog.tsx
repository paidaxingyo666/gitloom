/** 变基已推送到受保护分支的提交前的确认；默认焦点在“取消”，避免误按 Enter。 */
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { openDialog } from '@/state/dialogs';
import type { DialogProps } from '@/state/dialogs';
import { Button, Dialog, Icon } from '@/ui';

function PublishedDialog({ close }: DialogProps<boolean>) {
  const title = tr('Rebasing Published Commit', '变基已发布的提交');
  const cancel = (
    <Button key="cancel" variant="primary" data-default autoFocus onClick={() => close(false)}>
      {tr('Cancel', '取消')}
    </Button>
  );
  const go = (
    <Button key="go" onClick={() => close(true)}>
      {tr('Rebase Anyway', '仍然变基')}
    </Button>
  );
  return (
    <Dialog
      title={title}
      noTitleBar
      role="alertdialog"
      className="msg"
      onCancel={() => close(false)}
      footer={
        <div className="dlg-footer">
          <span className="dlg-footer-gap" />
          {isMac ? [go, cancel] : [cancel, go]}
        </div>
      }
    >
      <div className="msg-body">
        <Icon name="dialogWarning" size={32} />
        <div className="msg-main">
          <div className="msg-title">{title}</div>
          <div className="msg-text">
            {tr(
              'You are trying to rebase some commits already pushed to a protected branch.\nRebasing them would duplicate commits, which is not recommended and most likely unwanted.',
              '要变基的部分提交已推送到受保护分支。\n变基会产生重复的提交，不建议这样做，通常也不是想要的结果。',
            )}
          </div>
        </div>
      </div>
    </Dialog>
  );
}

export const confirmPublished = async (): Promise<boolean> => (await openDialog(PublishedDialog, {})) ?? false;
