/** “本地更改将被覆盖”与“未跟踪文件阻止操作”两类冲突的提示。 */
import { useMemo } from 'react';
import type { RepoPath, Root } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { services } from '@/services';
import { useChanges } from '@/state/changes';
import { openDialog } from '@/state/dialogs';
import type { DialogProps } from '@/state/dialogs';
import { notify, notifyError } from '@/state/notifications';
import type { NotificationAction } from '@/state/notifications';
import { getSettings } from '@/state/settings';
import { Button, Dialog, Toolbar } from '@/ui';
import { ChangesTree, itemKey, useChangesTree, useSelectedItems } from '@/ui/changes';
import type { ChangeItem } from '@/ui/changes';
import './branches.css';

export interface RootPaths {
  root: Root;
  files: RepoPath[];
}

export interface SmartOperationOptions {
  /** 操作名（小写英文），例如 merge、checkout。 */
  operation: string;
  title?: string;
  files: RootPaths[];
  allowForce: boolean;
  forceText?: string;
}

const ZH: Record<string, string> = {
  checkout: '签出', merge: '合并', rebase: '变基', 'cherry-pick': '优选', revert: '还原', pull: '拉取', update: '更新', reset: '重置', rollback: '回滚', 'branch creation': '创建分支', 'branch deletion': '删除分支', 'tag deletion': '删除标签', rename: '重命名',
};
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
export const operationZh = (op: string) => ZH[op.toLowerCase()] ?? op;
const title = (op: string) => op.split(/([- ])/).map(cap).join('');

/** 没有对应本地改动记录的路径（刷新滞后等）按普通修改显示，保证列表完整。 */
function toItems(files: RootPaths[], known: Map<string, ChangeItem> | null): ChangeItem[] {
  return files.flatMap((f) => f.files.map((path) => known?.get(itemKey({ root: f.root, path })) ?? { root: f.root, path, status: known ? ('unversioned' as const) : ('modified' as const) }));
}

function SmartOperationDialog({ operation, title: t, files, allowForce, forceText, close }: SmartOperationOptions & DialogProps<'smart' | 'force'>) {
  const snapshot = useChanges((s) => s.snapshot);
  const tree = useChangesTree();
  const selected = useSelectedItems(tree);
  const { items, tracked } = useMemo(() => {
    const known = new Map<string, ChangeItem>();
    for (const l of snapshot?.changelists ?? []) for (const c of l.changes) known.set(itemKey(c), c);
    const all = toItems(files, null).map((i) => known.get(itemKey(i)) ?? i);
    const tracked = new Set(all.filter((i) => known.has(itemKey(i))).map(itemKey));
    // 在本对话框里还原过的文件不再列出；快照尚未载入时全部列出。
    return { items: snapshot && tracked.size ? all.filter((i) => tracked.has(itemKey(i))) : all, tracked };
  }, [files, snapshot]);
  const stash = getSettings().git.saveChangesPolicy === 'stash';
  const name = title(operation);
  const zh = operationZh(operation);
  const rollback = async () => {
    try {
      await services.rollback(selected.map((i) => ({ root: i.root, path: i.path, ...(i.oldPath ? { oldPath: i.oldPath } : null) })));
    } catch (e) {
      notifyError(tr('Rollback failed', '回滚失败'), e);
    }
  };
  const smart = (
    <Button
      key="smart"
      data-default
      variant="primary"
      onClick={() => close('smart')}
      tooltip={stash ? tr(`Stash local changes, ${operation}, unstash`, `贮藏本地更改，${zh}，再恢复`) : tr(`Shelve local changes, ${operation}, unshelve`, `搁置本地更改，${zh}，再恢复`)}
    >
      {tr(`Smart ${name}`, `智能${zh}`)}
    </Button>
  );
  const cancel = (
    <Button key="cancel" autoFocus onClick={() => close()}>
      {tr(`Don't ${name}`, `不${zh}`)}
    </Button>
  );
  return (
    <Dialog
      title={t ?? tr(`Git ${name} Problem`, `Git ${zh}问题`)}
      width={580}
      height={420}
      minWidth={440}
      minHeight={260}
      sizeKey="branches.smartOperation"
      onOk={() => close('smart')}
      footer={
        <div className="dlg-footer">
          {allowForce && (
            <Button onClick={() => close('force')} tooltip={tr(`${name} and overwrite local changes`, `${zh}并覆盖本地更改`)}>
              {forceText ?? tr(`Force ${name}`, `强制${zh}`)}
            </Button>
          )}
          <span className="dlg-footer-gap" />
          {isMac ? [cancel, smart] : [smart, cancel]}
        </div>
      }
    >
      <div className="br-form br-fill">
        <div className="selectable">
          {tr(`Your local changes to the following files would be overwritten by ${operation}.`, `你对以下文件的本地更改将被${zh}覆盖。`)}
          <br />
          {stash
            ? tr(`GitLoom can stash the changes, ${operation} and unstash them after that.`, `GitLoom 可以先贮藏这些更改，${zh}后再恢复。`)
            : tr(`GitLoom can shelve the changes, ${operation} and unshelve them after that.`, `GitLoom 可以先搁置这些更改，${zh}后再恢复。`)}
        </div>
        <Toolbar
          label={tr('Changes', '更改')}
          items={[
            { icon: 'rollback', text: tr('Rollback…', '还原…'), disabled: !hasService('rollback') || !selected.length || !selected.every((i) => tracked.has(itemKey(i))), run: () => void rollback() },
            '-',
            { icon: 'expandAll', text: tr('Expand All', '全部展开'), run: () => tree.tree?.expandAll() },
            { icon: 'collapseAll', text: tr('Collapse All', '全部折叠'), run: () => tree.tree?.collapseAll() },
          ]}
        />
        <div className="br-box br-grow">
          <ChangesTree controller={tree} items={items} ariaLabel={tr('Changed files', '更改的文件')} empty={tr('No changes', '没有更改')} />
        </div>
      </div>
    </Dialog>
  );
}

/** 询问如何处理会被覆盖的本地更改；取消返回 null。 */
export async function askSmartOperation(o: SmartOperationOptions): Promise<'smart' | 'force' | null> {
  return (await openDialog(SmartOperationDialog, o)) ?? null;
}

interface UntrackedProps {
  title: string;
  operation: string;
  files: RootPaths[];
  /** 有仓库已经成功时改为询问是否回滚。 */
  proposal?: string;
}

function UntrackedFilesDialog({ title: t, operation, files, proposal, close }: UntrackedProps & DialogProps<true>) {
  const tree = useChangesTree();
  const items = useMemo(() => toItems(files, new Map()), [files]);
  const zh = operationZh(operation);
  return (
    <Dialog
      title={t}
      width={520}
      height={360}
      sizeKey="branches.untracked"
      okText={proposal ? tr('Rollback', '回滚') : tr('OK', '确定')}
      cancelText={proposal ? tr("Don't Rollback", '不回滚') : null}
      onOk={() => close(true)}
      onCancel={() => close()}
    >
      <div className="br-form br-fill">
        <div className="selectable">
          {tr(`These untracked working tree files would be overwritten by ${operation}. Please move, remove or add them before you can ${operation}.`, `以下未跟踪的工作树文件将被${zh}覆盖。请先移动、删除或添加它们，再执行${zh}。`)}
          {proposal && <div className="br-gap">{proposal}</div>}
        </div>
        <div className="br-box br-grow">
          <ChangesTree controller={tree} items={items} ariaLabel={tr('Untracked files', '未跟踪的文件')} />
        </div>
      </div>
    </Dialog>
  );
}

/** 部分仓库已成功、又被未跟踪文件拦下时询问是否回滚。 */
export async function askUntrackedRollback(o: { operation: string; files: RootPaths[]; proposal: string }): Promise<boolean> {
  return !!(await openDialog(UntrackedFilesDialog, { ...o, title: tr(`Could not ${o.operation}`, `无法${operationZh(o.operation)}`) }));
}

/** 只给出提示与文件列表，从不替用户删除或覆盖。 */
export function showUntrackedConflict({ operation, files, actions = [] }: { operation: string; files: RootPaths[]; /** 附加在“查看文件”之后。 */ actions?: NotificationAction[] }) {
  const zh = operationZh(operation);
  notify({
    type: 'error',
    title: tr(`Untracked Files Prevent ${title(operation)}`, `未跟踪文件阻止${zh}`),
    content: tr(`Move or commit them before ${operation}`, `请在${zh}前移动或提交它们`),
    actions: [
      {
        text: tr('View Files', '查看文件'),
        keepOpen: true,
        run: () => void openDialog(UntrackedFilesDialog, { title: tr(`Untracked Files Preventing ${title(operation)}`, `阻止${zh}的未跟踪文件`), operation, files }),
      },
      ...actions,
    ],
  });
}
