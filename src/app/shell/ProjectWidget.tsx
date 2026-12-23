import { useRef, useState } from 'react';
import { tr } from '@/i18n';
import { useProject } from '@/state/project';
import { Icon, ListPopup, tip } from '@/ui';
import type { ListItem } from '@/ui';
import { runActionLater } from '../actions/util';
import { Avatar } from '../Avatar';
import { displayPath, samePath } from '../paths';
import { openProjectPath, reloadRecent, useRecent } from '../projects';
import { focusWindow, refreshWindows, useAppWindows } from '../window';

type Choice = { action: string } | { window: string } | { path: string };

/** 主工具栏左侧的项目控件：头像、名称与项目切换弹窗。 */
export function ProjectWidget() {
  const project = useProject((s) => s.project)!;
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const show = async () => {
    if (open) return setOpen(false);
    await Promise.all([reloadRecent(), refreshWindows()]).catch(() => {});
    setOpen(true);
  };
  return (
    <>
      <button ref={button} type="button" className="widget widget-project" data-project-widget aria-haspopup="listbox" aria-expanded={open} onClick={() => void show()} {...tip(displayPath(project.path))}>
        <Avatar path={project.path} name={project.name} />
        <span className="ellipsis">{project.name}</span>
        <Icon name="chevronDown" />
      </button>
      {open && <ProjectPopup anchor={button.current!} onClose={() => setOpen(false)} />}
    </>
  );
}

function ProjectPopup({ anchor, onClose }: { anchor: Element; onClose: () => void }) {
  const project = useProject((s) => s.project)!;
  const recent = useRecent((s) => s.items);
  const windows = useAppWindows((s) => s.windows);
  const row = (path: string, name: string, branch: string | undefined, value: Choice): ListItem<Choice> => ({
    value,
    text: name,
    secondary: displayPath(path),
    secondaryIsPath: true,
    iconNode: <Avatar path={path} name={name} size={20} />,
    trailing: branch ? <span className="project-branch"><Icon name="branch" />{branch}</span> : undefined,
    searchText: `${name} ${path}`,
  });
  const branchOf = (path: string) => recent.find((r) => samePath(r.path, path))?.branch;
  const opened = windows.filter((w) => w.path);
  const current = opened.length ? [] : [{ label: '', path: project.path, name: project.name }];
  const openRows = [...current, ...opened].map((w) => row(w.path!, w.name!, branchOf(w.path!), { window: w.label }));
  const recentRows = recent.filter((r) => r.exists && !samePath(r.path, project.path) && !opened.some((w) => samePath(w.path!, r.path))).slice(0, 100).map((r) => row(r.path, r.name, r.branch, { path: r.path }));
  if (openRows[0]) openRows[0].separatorAbove = tr('Open Projects', '已打开的项目');
  if (recentRows[0]) recentRows[0].separatorAbove = tr('Recent Projects', '最近的项目');
  const items: ListItem<Choice>[] = [
    { value: { action: 'project.open' }, text: tr('Open…', '打开…'), icon: 'open' },
    { value: { action: 'project.clone' }, text: tr('Clone Repository…', '克隆仓库…') },
    { value: { action: 'project.init' }, text: tr('New Repository…', '新建仓库…') },
    ...openRows,
    ...recentRows,
  ];
  return (
    <ListPopup<Choice>
      anchor={anchor}
      items={items}
      minWidth={360}
      onClose={onClose}
      onChoose={(v) => {
        if ('action' in v) runActionLater(v.action);
        else if ('window' in v) void focusWindow(v.window);
        else void openProjectPath(v.path);
      }}
    />
  );
}
