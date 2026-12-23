/** Git 工具窗口中的“工作树”标签。 */
import { useMemo, useState } from 'react';
import type { Worktree } from '@/api/contract';
import { displayPath } from '@/app/paths';
import { useAppWindows } from '@/app/window';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { notifyError } from '@/state/notifications';
import { reloadRepos, useProject } from '@/state/project';
import { EmptyState, Icon, Toolbar, openExternal, openMenuAt } from '@/ui';
import { VirtualTable, emptySelection, selectRow, selectedRows } from '@/ui/list';
import type { Column } from '@/ui/list';
import './branches.css';
import { newWorktree } from './WorktreeDialog';
import { deleteWorktrees, openWorktree, windowOf, worktreeName } from './worktrees';

const HELP = 'https://git-scm.com/docs/git-worktree';

export function WorktreesTab() {
  const repos = useProject((s) => s.repos);
  const repo = repos[0];
  // 窗口开关会改变“打开”的可用性。
  useAppWindows();
  const items = useMemo(() => (repo ? [...repo.worktrees].sort((a, b) => Number(b.isMain) - Number(a.isMain)) : []), [repo]);
  const [selection, setSelection] = useState(emptySelection);
  const columns = useMemo<Column<Worktree>[]>(
    () => [
      { id: 'check', title: '', width: 24, minWidth: 24, render: (w) => (w.isCurrent ? <Icon name="checked" /> : null) },
      { id: 'name', title: tr('Name', '名称'), width: 200, render: (w) => <span className="ellipsis">{w.isMain ? <b>{worktreeName(w)}</b> : worktreeName(w)}</span>, text: worktreeName },
      { id: 'branch', title: tr('Branch', '分支'), width: 200, render: (w) => <span className="ellipsis br-gray">{w.branch ?? tr('<detached>', '<分离>')}</span>, text: (w) => w.branch ?? '<detached>' },
      {
        id: 'path', title: tr('Path', '路径'), flex: true, minWidth: 120,
        render: (w) => <span className="ellipsis br-gray">{displayPath(w.path)}{w.locked && ` · ${tr('locked', '已锁定')}`}{w.prunable && ` · ${tr('missing', '目录不存在')}`}</span>,
        text: (w) => displayPath(w.path),
      },
    ],
    [],
  );
  if (repos.length > 1)
    return <EmptyState style={{ height: '100%' }} lines={[tr('Git worktrees are currently not supported for projects with multiple repositories', '目前不支持在包含多个仓库的项目中使用 Git 工作树')]} />;
  if (!repo) return null;
  const selected = selectedRows(selection).map((i) => items[i]).filter(Boolean);
  const canOpen = selected.length === 1 && !selected[0].isCurrent && !selected[0].prunable && !windowOf(selected[0].path);
  const canDelete = selected.length > 0 && selected.every((w) => !w.isCurrent && !w.isMain);
  const open = () => canOpen && void openWorktree(selected[0].path);
  const remove = () => canDelete && void deleteWorktrees(repo.root, selected);
  const create = () => void newWorktree(repo.root, repo.branch ? { kind: 'local', name: repo.branch } : undefined);
  const refresh = () => void reloadRepos().catch((e) => notifyError(tr('Could not refresh repositories', '无法刷新仓库信息'), e));
  return (
    <div className="br-side" data-context="worktrees">
      <Toolbar
        vertical
        className="br-side-bar"
        label={tr('Worktrees', '工作树')}
        items={[
          { icon: 'add', text: tr('New Worktree…', '新建工作树…'), disabled: repo.fresh, run: create },
          { icon: 'delete', text: tr('Delete…', '删除…'), disabled: !canDelete, run: remove },
          { icon: 'refresh', text: tr('Refresh', '刷新'), run: refresh },
          '-',
          { icon: 'help', text: tr('What is a Git worktree', '什么是 Git 工作树'), run: () => void openExternal(HELP) },
        ]}
      />
      <div className="br-grow">
        <div className={items.length > 1 ? 'br-grow' : 'br-only'}><VirtualTable<Worktree>
          source={items}
          columns={columns}
          header="invisible"
          selection={selection}
          onSelectionChange={setSelection}
          onActivate={open}
          onKeyDown={(e) => (e.key === 'Delete' || (isMac && e.key === 'Backspace')) && remove()}
          onContextMenu={(e) => {
            if (e.row !== null && !selectedRows(selection).includes(e.row)) setSelection(selectRow(e.row));
            openMenuAt({ left: e.x, top: e.y, right: e.x, bottom: e.y }, () => [
              { text: tr('Open', '打开'), disabled: !canOpen, run: () => void open() },
              '-',
              { text: tr('Delete…', '删除…'), icon: 'delete', disabled: !canDelete, run: () => void remove() },
            ]);
          }}
          dataAttrs={{ 'data-tool-window-focus': true }}
          ariaLabel={tr('Worktrees', '工作树')}
        /></div>
        {items.length <= 1 && (
          <EmptyState
            className="br-under"
            lines={[
              tr('No linked worktrees', '没有链接的工作树'),
              { link: tr('Create worktree…', '创建工作树…'), onClick: create },
              { link: tr('What is a Git worktree', '什么是 Git 工作树'), onClick: () => void openExternal(HELP) },
            ]}
          />
        )}
      </div>
    </div>
  );
}
