import { useEffect, useState } from 'react';
import { rpc } from '@/api/client';
import type { AppInfo } from '@/api/contract';
import { tr } from '@/i18n';
import { services } from '@/services';
import { openDialog } from '@/state/dialogs';
import type { DialogProps } from '@/state/dialogs';
import { Dialog } from '@/ui';
import './About.css';
import { Logo } from './Logo';

const PLATFORM = { macos: 'macOS', windows: 'Windows', linux: 'Linux' };

function AboutDialog({ close }: DialogProps<void>) {
  const [info, setInfo] = useState<AppInfo | null>(null);
  useEffect(() => void rpc('app.info', {}).then(setInfo, () => {}), []);
  const text = info ? [`GitLoom ${info.version}`, `${PLATFORM[info.platform]} · Git ${info.git.version || '—'}`, info.git.path].filter(Boolean).join('\n') : '';
  return (
    <Dialog title={tr('About GitLoom', '关于 GitLoom')} width={460} onOk={() => close()} okText={tr('Close', '关闭')} cancelText={null} extraButtons={[{ text: tr('Copy and Close', '复制并关闭'), run: () => (void services.copyToClipboard(text), close()) }]}>
      <div className="about">
        <Logo size={56} />
        <div className="about-body selectable">
          <div className="about-name">GitLoom {info?.version}</div>
          <div>{tr('Standalone Git client', '独立 Git 客户端')}</div>
          {info && (
            <div className="secondary">
              {PLATFORM[info.platform]}
              <br />
              Git {info.git.version || '—'}
              <br />
              {info.git.path}
            </div>
          )}
          <div className="secondary about-notice">
            {tr(
              'Icons and interface conventions come from IntelliJ IDEA Community Edition, © JetBrains s.r.o., used under the Apache License 2.0. This product is not affiliated with JetBrains.',
              '图标与界面约定来自 IntelliJ IDEA Community Edition（© JetBrains s.r.o.），依 Apache License 2.0 使用。本产品与 JetBrains 无关联。',
            )}
          </div>
        </div>
      </div>
    </Dialog>
  );
}

export const openAbout = () => openDialog(AboutDialog, {});
