import { useMemo, useState } from 'react';
import { runAction } from '@/actions/registry';
import { rpc } from '@/api/client';
import type { RecentProject, Settings } from '@/api/contract';
import { Avatar } from '@/app/Avatar';
import { Logo } from '@/app/Logo';
import { useFolderDrag } from '@/app/dropFolder';
import { displayPath } from '@/app/paths';
import { openProjectPath, removeRecent, useRecent } from '@/app/projects';
import { TitleBar } from '@/app/shell/MainToolbar';
import { openWindow } from '@/app/window';
import { MainMenuButton } from '@/app/shell/MainMenuButton';
import { cancelClone, removeClone, startClone, useClones } from '@/features/clone/clones';
import type { CloneJob } from '@/features/clone/clones';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { services } from '@/services';
import { patchSettings, useSettings } from '@/state/settings';
import { useTasks } from '@/state/tasks';
import { ActionLink, Button, Checkbox, Highlighted, Icon, IconButton, ProgressBar, SearchField, Select, confirm, cx, match, openMenuAt } from '@/ui';
import type { MenuEntry } from '@/ui';
import { VirtualList, selectedRows } from '@/ui/list';
import type { RowSelection } from '@/ui/list';
import { useAppVersion } from './version';
import './welcome.css';

type Tab = 'projects' | 'customize';

/** 没有打开项目时的欢迎页。 */
export function Welcome() {
  const [tab, setTab] = useState<Tab>('projects');
  const over = useFolderDrag((s) => s.over);
  const version = useAppVersion();
  const tabs: [Tab, string][] = [['projects', tr('Projects', '项目')], ['customize', tr('Customize', '自定义')]];
  return (
    <div className="welcome">
      <TitleBar className="welcome-title">
        {!isMac && <MainMenuButton />}
        <span className="welcome-title-text">{tr('Welcome to GitLoom', '欢迎使用 GitLoom')}</span>
      </TitleBar>
      <div className="welcome-body">
        <aside className="welcome-side">
          <div className="welcome-brand">
            <Logo size={28} />
            <div>
              <div className="welcome-name">GitLoom</div>
              <div className="secondary">{version}</div>
            </div>
          </div>
          <div role="tablist" aria-orientation="vertical" className="welcome-tabs" onKeyDown={(e) => {
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
            e.preventDefault();
            const next = tab === 'projects' ? 'customize' : 'projects';
            setTab(next);
            e.currentTarget.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus();
          }}>
            {tabs.map(([id, text]) => (
              <button key={id} type="button" role="tab" data-tab={id} aria-selected={tab === id} tabIndex={tab === id ? 0 : -1} className={cx('welcome-tab', tab === id && 'selected')} onClick={() => setTab(id)}>{text}</button>
            ))}
          </div>
          <span style={{ flex: 1 }} />
          <div className="welcome-corner">
            <IconButton icon="settings" text={tr('Settings', '设置')} onClick={() => runAction('app.settings')} />
            <IconButton icon="help" text={tr('Help', '帮助')} onClick={(e) => openMenuAt(e.currentTarget, ['app.keymap', 'app.showDataDir', 'app.about'], { placement: 'top-start' })} />
          </div>
        </aside>
        <main className="welcome-main">{tab === 'projects' ? <Projects /> : <Customize />}</main>
        {over && <div className="welcome-drop">{tr('Drop files here to open', '拖放到此处打开')}</div>}
      </div>
    </div>
  );
}

function Projects() {
  const items = useRecent((s) => s.items);
  const loaded = useRecent((s) => s.loaded);
  const clones = useClones((s) => s.jobs);
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState<RowSelection | undefined>();
  const shown = useMemo(() => {
    const q = query.trim();
    return q ? items.filter((r) => match(q, r.name) || match(q, displayPath(r.path))) : items;
  }, [items, query]);
  if (loaded && !items.length && !clones.length) return <NoProjects />;

  const selected = (sel = selection): RecentProject[] => (sel ? selectedRows(sel).map((i) => shown[i]).filter(Boolean) : []);
  const open = async (list: RecentProject[]) => {
    const [first, ...rest] = list.filter((r) => r.exists);
    if (!first) return;
    for (const r of rest) await openWindow(r.path);
    await openProjectPath(first.path, 'this');
  };
  const remove = async (list: RecentProject[]) => {
    if (!list.length) return;
    const ok = await confirm({
      title: tr('Remove Recent Project', '移除最近的项目'),
      message: tr(list.length === 1 ? `Remove "${list[0].name}" from the recent projects list?` : `Remove ${list.length} projects from the recent projects list?`, list.length === 1 ? `要从最近的项目中移除“${list[0].name}”吗？` : `要从最近的项目中移除 ${list.length} 个项目吗？`) + '\n' + tr('Files on disk are not affected.', '磁盘上的文件不受影响。'),
      okText: tr('Remove', '移除'),
    });
    if (ok) await removeRecent(list.map((r) => r.path));
  };
  const menu = (list: RecentProject[]): MenuEntry[] => [
    { text: tr('Open Selected', '打开所选'), disabled: !list.some((r) => r.exists), run: () => open(list) },
    { text: tr('Open in New Window', '在新窗口中打开'), disabled: !list.some((r) => r.exists), run: async () => { for (const r of list) if (r.exists) await openWindow(r.path); } },
    '-',
    { text: isMac ? tr('Reveal in Finder', '在访达中显示') : tr('Show in Explorer', '在资源管理器中显示'), disabled: list.length !== 1 || !list[0].exists, run: async () => void (await rpc('app.revealInFileManager', { path: list[0].path })) },
    { text: tr('Copy Path', '复制路径'), icon: 'copy', run: () => services.copyToClipboard(list.map((r) => r.path).join('\n')) },
    '-',
    { text: tr('Remove from Recent Projects…', '从最近的项目中移除…'), shortcut: isMac ? '⌫' : 'Delete', run: () => remove(list) },
  ];

  return (
    <>
      <div className="welcome-bar">
        <SearchField value={query} onChange={setQuery} placeholder={tr('Search projects', '搜索项目')} autoFocus style={{ flex: 1 }} onEnter={() => shown.length > 0 && void open(selected().length ? selected() : [shown[0]])}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowDown') return;
            e.preventDefault();
            document.querySelector<HTMLElement>('.welcome-list')?.focus();
          }} />
        <Button onClick={() => runAction('project.clone')}>{tr('Clone Repository', '克隆仓库')}</Button>
        <Button onClick={() => runAction('project.open')}>{tr('Open', '打开')}</Button>
        <IconButton icon="moreVertical" text={tr('More Actions', '更多操作')} onClick={(e) => openMenuAt(e.currentTarget, [{ action: 'project.init', text: tr('New Repository…', '新建仓库…') }], { placement: 'bottom-end' })} />
      </div>
      {clones.map((j) => <CloneRow key={j.id} job={j} />)}
      <VirtualList<RecentProject>
        className="welcome-list"
        source={shown}
        rowHeight={48}
        selection={selection}
        onSelectionChange={setSelection}
        ariaLabel={tr('Recent Projects', '最近的项目')}
        empty={loaded ? tr('Nothing found', '未找到') : undefined}
        // 单击即打开；带修饰键时是多选。
        onRowClick={(i, e) => { if (e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !(e.target as Element).closest('button')) void open([shown[i]]); }}
        onActivate={(i, via) => via === 'keyboard' && void open(selected().length ? selected() : [shown[i]])}
        onKeyDown={(e) => {
          if (e.key !== 'Delete' && e.key !== 'Backspace') return;
          e.preventDefault();
          void remove(selected());
        }}
        onContextMenu={(e) => { const list = selected(); if (list.length) openMenuAt({ left: e.x, right: e.x, top: e.y, bottom: e.y }, menu(list), { gap: 0 }); }}
        renderRow={(r) => r && <ProjectRow r={r} query={query} onRemove={() => void remove([r])} onMenu={(el) => openMenuAt(el, menu([r]), { placement: 'bottom-end' })} />}
      />
    </>
  );
}

function ProjectRow({ r, query, onRemove, onMenu }: { r: RecentProject; query: string; onRemove: () => void; onMenu: (el: Element) => void }) {
  const path = displayPath(r.path);
  return (
    <div className={cx('vl-content', 'welcome-row', !r.exists && 'missing')}>
      <Avatar path={r.path} name={r.name} size={24} />
      <div className="welcome-row-text">
        <div className="ellipsis"><Highlighted text={r.name} ranges={match(query, r.name)?.ranges} /></div>
        <div className="welcome-path ellipsis"><Highlighted text={path} ranges={match(query, path)?.ranges} />{!r.exists && ` ${tr('(unavailable)', '（不可用）')}`}</div>
      </div>
      {r.branch && <span className="welcome-branch ellipsis"><Icon name="branch" /> {r.branch}</span>}
      <span className="welcome-row-button">
        {r.exists ? <IconButton icon="moreVertical" tabIndex={-1} text={tr('More Actions', '更多操作')} onClick={(e) => onMenu(e.currentTarget)} /> : <IconButton icon="recentRemove" tabIndex={-1} text={tr('Remove from Recent Projects…', '从最近的项目中移除…')} onClick={onRemove} />}
      </span>
    </div>
  );
}

function CloneRow({ job }: { job: CloneJob }) {
  const task = useTasks((s) => s.tasks.find((t) => t.id === job.id));
  const failed = job.state === 'failed';
  return (
    <div className="welcome-clone">
      <Avatar path={job.path} name={job.directoryName} size={24} />
      <div className="welcome-row-text">
        <div className="ellipsis">{job.directoryName}</div>
        {failed ? <div className="welcome-failed" title={job.error}>{job.error}</div> : (
          <>
            <ProgressBar value={task?.fraction ?? null} width="100%" label={job.directoryName} />
            <div className="welcome-path ellipsis">{task?.canceling ? tr('Stopping…', '正在停止…') : task?.text || tr('Cloning…', '正在克隆…')}</div>
          </>
        )}
      </div>
      {failed && <ActionLink onClick={() => void startClone({ url: job.url, parentDir: job.parentDir, directoryName: job.directoryName, depth: job.depth })}>{tr('Retry', '重试')}</ActionLink>}
      <IconButton icon="closeSmall" text={failed ? tr('Remove', '移除') : tr('Cancel', '取消')} disabled={task?.canceling} onClick={() => (failed ? removeClone(job.id) : void cancelClone(job))} />
    </div>
  );
}

function NoProjects() {
  const buttons = [['project.init', 'welcomeNew', tr('New Repository', '新建仓库')], ['project.open', 'welcomeOpen', tr('Open', '打开')], ['project.clone', 'welcomeClone', tr('Clone Repository', '克隆仓库')]] as const;
  return (
    <div className="welcome-empty">
      <h1>{tr('Welcome to GitLoom', '欢迎使用 GitLoom')}</h1>
      <p>{tr('Create a new repository to start from scratch.', '新建仓库从零开始。')}</p>
      <p>{tr('Open existing repository from disk or version control.', '从磁盘或版本控制打开已有仓库。')}</p>
      <div className="welcome-big">
        {buttons.map(([id, icon, text]) => (
          <button key={id} type="button" onClick={() => runAction(id)}><span className="welcome-big-icon"><Icon name={icon} /></span>{text}</button>
        ))}
      </div>
    </div>
  );
}

const SIZES = Array.from({ length: 12 }, (_, i) => i + 10);

function Customize() {
  const a = useSettings((s) => s.appearance);
  const set = (p: Partial<Settings['appearance']>) => void patchSettings({ appearance: p });
  return (
    <div className="welcome-customize">
      <h2>{tr('Appearance', '外观')}</h2>
      <label>{tr('Theme:', '主题：')}</label>
      <Select<Settings['appearance']['theme']> value={a.theme} onChange={(theme) => set({ theme })} aria-label={tr('Theme:', '主题：')} options={[{ value: 'system', label: tr('Sync with OS', '跟随系统') }, { value: 'dark', label: tr('Dark', '深色') }, { value: 'light', label: tr('Light', '浅色') }]} />
      <label>{tr('Language:', '语言：')}</label>
      <Select<Settings['appearance']['language']> value={a.language} onChange={(language) => set({ language })} aria-label={tr('Language:', '语言：')} options={[{ value: 'system', label: tr('Sync with OS', '跟随系统') }, { value: 'zh', label: '简体中文' }, { value: 'en', label: 'English' }]} />
      <label>{tr('Interface font size:', '界面字号：')}</label>
      <Select value={a.uiFontSize} onChange={(uiFontSize) => set({ uiFontSize })} aria-label={tr('Interface font size:', '界面字号：')} options={(SIZES.includes(a.uiFontSize) ? SIZES : [a.uiFontSize, ...SIZES]).map((v) => ({ value: v, label: String(v) }))} />
      <span />
      <Checkbox checked={a.compactMode} onChange={(compactMode) => set({ compactMode })}>{tr('Compact mode', '紧凑模式')}</Checkbox>
      <span />
      <ActionLink onClick={() => void services.openSettings()}>{tr('All settings…', '全部设置…')}</ActionLink>
    </div>
  );
}
