/** 提交工具窗口的 Commit 标签：按设置显示变更列表或暂存区。 */
import { ToolWindowActions } from '@/app/toolWindowContext';
import { tr } from '@/i18n';
import { notifyError } from '@/state/notifications';
import { useProject } from '@/state/project';
import { getSettings, patchSettings, setUiState, useSettings } from '@/state/settings';
import { EmptyState, IconButton, Splitter, openMenuAt, type MenuEntry } from '@/ui';
import { ChangesView, DOUBLE_CLICK } from './ChangesView';
import { CommitPanel } from './CommitPanel';
import { OperationBanners } from './OperationBanner';
import { StageView } from './stage/StageView';
import './commit.css';

const setMode = (stagingAreaEnabled: boolean) => void patchSettings({ git: { stagingAreaEnabled } }).catch((e) => notifyError(tr('Failed to save settings', '保存设置失败'), e));

function gearMenu(): MenuEntry[] {
  const s = getSettings();
  const double = s.ui[DOUBLE_CLICK] === 'source' ? 'source' : 'diff';
  return [
    {
      text: tr('Show on Double-Click', '双击时显示'),
      submenu: [
        { text: tr('Diff', '差异'), checked: double === 'diff', run: () => setUiState(DOUBLE_CLICK, 'diff') },
        { text: tr('Source', '源文件'), checked: double === 'source', run: () => setUiState(DOUBLE_CLICK, 'source') },
      ],
    },
    {
      text: tr('Configure Local Changes', '配置本地更改'),
      submenu: [
        { text: tr('Staging Area', '暂存区'), checked: s.git.stagingAreaEnabled, run: () => setMode(true) },
        { text: tr('Changelists', '变更列表'), checked: !s.git.stagingAreaEnabled, run: () => setMode(false) },
      ],
    },
    { action: 'stage.commitAll', hideWhenDisabled: true },
  ];
}

export function CommitToolWindow() {
  const staging = useSettings((s) => s.git.stagingAreaEnabled);
  const hasRepos = useProject((s) => s.repos.length > 0);
  const ready = useProject((s) => s.ready);
  if (!hasRepos) return <EmptyState style={{ height: '100%' }} lines={[ready ? tr('No Git repositories', '没有 Git 仓库') : tr('Loading changes…', '正在加载更改…')]} />;
  return (
    <div className="cmt" data-context="commit">
      <ToolWindowActions>
        <IconButton icon="settings" text={tr('Show Options Menu', '显示选项菜单')} onClick={(e) => openMenuAt(e.currentTarget, gearMenu, { placement: 'bottom-end' })} />
      </ToolWindowActions>
      <OperationBanners />
      <Splitter
        key={staging ? 'stage' : 'lists'}
        className="cmt-split"
        direction="vertical"
        unit="ratio"
        defaultSize={0.7}
        storageKey={staging ? 'stage.split' : 'commit.split'}
        minFirst={90}
        minSecond={150}
        first={staging ? <StageView /> : <ChangesView />}
        second={<CommitPanel />}
      />
    </div>
  );
}
