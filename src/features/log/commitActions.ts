/** 作用于所选提交的动作。右键菜单、工具栏与快捷键共用同一份文案、条件与实现。 */
import { registerActions, type Action, type Shortcut } from '@/actions/registry';
import type { LogRow, Root } from '@/api/contract';
import { guard, hasService } from '@/app/serviceUtil';
import { FilesDiff } from '@/features/branches/FilesDiff';
import { changeToDiffFile } from '@/features/diff/request';
import { rpc } from '@/api/client';
import { tr } from '@/i18n';
import { services, type Services } from '@/services';
import { useChanges } from '@/state/changes';
import { openGitTab } from '@/state/layout';
import { notify } from '@/state/notifications';
import { getRepo, useProject } from '@/state/project';
import { runTask } from '@/state/tasks';
import { choose } from '@/ui';
import { editBlocked, type EditKind } from './editCheck';
import { authorText, formatDate, formatTime, shorten, shortHash } from './format';
import type { LogModel } from './model';
import { activeLogModel } from './tabs';

export interface Ctx {
  model: LogModel;
  /** 所选提交，按界面次序（新到旧）。 */
  commits: LogRow[];
  one: LogRow | null;
}

export function context(): Ctx | null {
  const model = activeLogModel();
  if (!model) return null;
  const { selected, selectedCount } = model.state.getState();
  return { model, commits: selected, one: selectedCount === 1 && selected.length === 1 ? selected[0] : null };
}

export interface CommitAction {
  id: string;
  text: (c: Ctx) => string;
  icon?: string;
  shortcut?: Shortcut;
  needs?: keyof Services;
  visible?: (c: Ctx) => boolean;
  enabled?: (c: Ctx) => boolean;
  /** 禁用原因；返回非空即视为禁用。 */
  reason?: (c: Ctx) => string | null;
  run: (c: Ctx) => unknown;
}

const single = (c: Ctx) => !!c.one;
const any = (c: Ctx) => c.commits.length > 0;
const id = ({ root, hash }: LogRow) => ({ root, hash });
/** 需要按应用次序（旧到新）处理的操作。 */
const oldestFirst = (c: Ctx) => [...c.commits].reverse();
const edit = (kind: EditKind) => (c: Ctx) => editBlocked(c.commits, kind);
const sameRoot = (c: Ctx) => c.commits.every((x) => x.root === c.commits[0].root);
const plural = (c: Ctx, one: string, many: string) => (c.commits.length > 1 ? many : one);

function hasChangesToCommit(root: Root): boolean {
  const s = useChanges.getState().snapshot;
  // 快照未就绪时不阻止，提交窗口会给出实际内容。
  return !s || !s.changelists.length || s.changelists.some((l) => l.changes.some((c) => c.root === root));
}
const fixupReason = (c: Ctx) => edit('fixup')(c) ?? (c.one && !hasChangesToCommit(c.one.root) ? tr('Nothing to commit', '没有要提交的内容') : null);

/** 提交上唯一的分支名（远程分支去掉远程名），用来预填新分支名。 */
export function suggestedBranch(row: LogRow): string | undefined {
  const remotes = getRepo(row.root)?.remotes.map((r) => r.name) ?? [];
  const names = new Set(
    row.refs.flatMap((r) => {
      if (r.kind === 'local') return [r.name];
      if (r.kind !== 'remote') return [];
      const remote = remotes.filter((x) => r.name.startsWith(`${x}/`)).sort((a, b) => b.length - a.length)[0];
      return [remote ? r.name.slice(remote.length + 1) : r.name];
    }),
  );
  return names.size === 1 ? [...names][0] : undefined;
}

/** 两个版本之间的文件；有路径过滤时只看相关文件。 */
async function compareVersions(c: Ctx) {
  const [newer, older] = c.commits;
  const { root } = newer;
  const side = (r: LogRow) => ({ rev: r.hash, label: shortHash(r.hash) });
  const paths = c.model.state.getState().filter.paths?.filter((p) => p.root === root && p.path).map((p) => p.path);
  const title = tr(`Changes Between ${shortHash(older.hash)} and ${shortHash(newer.hash)}`, `${shortHash(older.hash)} 与 ${shortHash(newer.hash)} 之间的更改`);
  if (!paths?.length) return openGitTab({ id: `diff-files:${root}:${older.hash}..${newer.hash}`, title, component: FilesDiff, props: { roots: [root], a: side(older), b: side(newer), current: '' }, closable: true });
  const files = await runTask(tr('Loading changes…', '正在加载更改…'), (taskId) => rpc('diff.files', { root, from: older.hash, to: newer.hash, paths, taskId }));
  if (!files.length) return notify({ type: 'info', key: 'log.compare', title, content: tr('No changes that affect selected paths.', '没有影响所选路径的更改。') });
  services.openDiff({ key: `log-compare:${root}:${older.hash}..${newer.hash}`, title, place: 'log', index: 0, files: files.map((f) => changeToDiffFile(root, f, { kind: 'revision', rev: older.hash }, { kind: 'revision', rev: newer.hash })) });
}

export const oneLine = (c: LogRow) => {
  const [subject, who, date, time] = [shorten(c.subject, 40, 0, '...'), authorText(c), formatDate(c.authorTime), formatTime(c.authorTime)];
  return tr(`${shortHash(c.hash)} "${subject}" by ${who} on ${date} at ${time}`, `${shortHash(c.hash)} “${subject}” ${who}，${date} ${time}`);
};

async function goAdjacent({ model }: Ctx, direction: 'parent' | 'child') {
  const rows = await model.adjacent(direction);
  if (rows.length === 1) return model.select(rows[0].row);
  if (!rows.length) return;
  const el = model.table?.root()?.querySelector('.vl-row.vl-selected .log-subject') ?? null;
  const pick = await choose({
    title: direction === 'parent' ? tr('Select Parent to Navigate', '选择要跳转的父提交') : tr('Select Child to Navigate', '选择要跳转的子提交'),
    items: rows.map((r, i) => ({ value: r.row, text: `${i + 1}: ${oneLine(r.commit)}` })),
    anchor: el,
  });
  if (pick !== undefined) model.select(pick);
}

export const COMMIT_ACTIONS: CommitAction[] = [
  { id: 'log.copyRevision', text: () => tr('Copy Revision Number', '复制修订号'), icon: 'copy', shortcut: { mac: 'Mod+Alt+Shift+C', win: 'Ctrl+Alt+Shift+C' }, enabled: any, run: (c) => services.copyToClipboard(oldestFirst(c).map((x) => x.hash).join(' ')) },
  {
    id: 'log.createPatch', text: () => tr('Create Patch…', '创建补丁…'), icon: 'patch', needs: 'createPatch', enabled: any,
    run: (c) => services.createPatch({ kind: 'commits', commits: oldestFirst(c).map(id) }, c.one?.subject ?? ''),
  },
  {
    id: 'log.cherryPick', text: () => tr('Cherry-Pick', '拣选'), icon: 'cherryPick', needs: 'cherryPick', enabled: any,
    reason: (c) => (c.commits.some((x) => getRepo(x.root)?.state === 'cherryPicking') ? tr('Cherry-pick is already in progress', '正在进行拣选') : null),
    run: (c) => services.cherryPick(oldestFirst(c).map(id)),
  },
  { id: 'log.browseRevision', text: () => tr('Show Repository at Revision', '显示此修订的仓库'), needs: 'browseRevision', enabled: single, run: (c) => services.browseRevision(c.one!.root, c.one!.hash) },
  { id: 'log.compareVersions', text: () => tr('Compare Versions', '比较版本'), icon: 'diff', visible: (c) => c.commits.length === 2, enabled: sameRoot, run: compareVersions },
  { id: 'log.compareLocal', text: () => tr('Compare with Local', '与本地比较'), icon: 'diff', needs: 'compareWithWorktree', visible: single, run: (c) => services.compareWithWorktree(c.one!.root, c.one!.hash) },
  {
    id: 'log.reset', text: () => tr('Reset Current Branch to Here…', '将当前分支重置到此处…'), icon: 'reset', needs: 'resetTo',
    // 每个仓库至多一个提交。
    enabled: (c) => any(c) && new Set(c.commits.map((x) => x.root)).size === c.commits.length,
    run: ({ commits: [first, ...rest] }) => services.resetTo(first.root, first.hash, rest.map(id)),
  },
  {
    id: 'log.revert', text: (c) => tr(plural(c, 'Revert Commit', 'Revert Commits'), '还原提交'), icon: 'rollback', needs: 'revertCommits', enabled: any,
    reason: (c) => (c.commits.some((x) => x.parents.length > 1) ? tr('Reverting merge commits is not allowed', '不允许还原合并提交') : null),
    run: (c) => services.revertCommits(c.commits.map(id)),
  },
  {
    id: 'log.undo', text: () => tr('Undo Commit…', '撤销提交…'), needs: 'undoCommit', enabled: single,
    reason: (c) => edit('undoCommit')(c) ?? (c.one && c.one.hash !== getRepo(c.one.root)?.head ? tr('The selected commit is not the last in the current branch', '所选提交不是当前分支的最后一个提交') : null),
    run: (c) => services.undoCommit(c.one!),
  },
  { id: 'log.reword', text: () => tr('Edit Commit Message…', '编辑提交消息…'), shortcut: { mac: ['F2', 'Shift+F6'], win: ['F2', 'Shift+F6'] }, needs: 'reword', enabled: single, reason: edit('reword'), run: (c) => services.reword(c.one!) },
  { id: 'log.fixup', text: () => tr('Fixup…', '修正…'), needs: 'fixup', enabled: single, reason: fixupReason, run: (c) => services.fixup(c.one!) },
  { id: 'log.squashInto', text: () => tr('Squash Into…', '压缩到…'), needs: 'squashInto', enabled: single, reason: fixupReason, run: (c) => services.squashInto(c.one!) },
  { id: 'log.drop', text: (c) => tr(plural(c, 'Drop Commit', 'Drop Commits'), '丢弃提交'), needs: 'dropCommits', enabled: any, reason: edit('drop'), run: (c) => services.dropCommits(c.commits) },
  { id: 'log.squash', text: () => tr('Squash Commits…', '压缩提交…'), needs: 'squashCommits', visible: (c) => c.commits.length > 1, reason: edit('squash'), run: (c) => services.squashCommits(c.commits) },
  { id: 'log.rebaseFrom', text: () => tr('Interactively Rebase from Here…', '从此处交互式变基…'), needs: 'interactiveRebaseFrom', enabled: single, reason: edit('interactive'), run: (c) => services.interactiveRebaseFrom(c.one!.root, c.one!.hash) },
  { id: 'log.pushUpTo', text: () => tr('Push All up to Here…', '推送到此处为止的所有提交…'), icon: 'push', needs: 'openPush', enabled: single, run: (c) => services.openPush({ roots: [c.one!.root], upTo: id(c.one!) }) },
  {
    id: 'log.newBranch', text: () => tr('New Branch…', '新建分支…'), icon: 'add', shortcut: { mac: 'Mod+Alt+N', win: 'Ctrl+Alt+N' }, needs: 'newBranchDialog', enabled: any,
    reason: (c) => (c.commits.length > 1 ? tr('Select single commit to create a new branch', '选择单个提交以创建新分支') : null),
    run: ({ one }) => services.newBranchDialog([one!.root], { start: one!.hash, startLabel: shortHash(one!.hash), name: suggestedBranch(one!) }),
  },
  { id: 'log.newTag', text: () => tr('New Tag…', '新建标记…'), needs: 'newTagDialog', enabled: single, run: (c) => services.newTagDialog(c.one!.root, c.one!.hash) },
  { id: 'log.goChild', text: () => tr('Go to Child Commit', '转到子提交'), shortcut: { mac: 'Left', win: 'Left' }, enabled: single, run: (c) => goAdjacent(c, 'child') },
  { id: 'log.goParent', text: () => tr('Go to Parent Commit', '转到父提交'), shortcut: { mac: 'Right', win: 'Right' }, enabled: single, run: (c) => goAdjacent(c, 'parent') },
];

/** 同一动作未结束时不重复执行（连按快捷键、双击菜单项）。 */
const running = new Set<string>();

function toAction(a: CommitAction): Action {
  const usable = (c: Ctx) => (!a.needs || hasService(a.needs)) && (a.enabled?.(c) ?? true) && !a.reason?.(c);
  return {
    id: a.id,
    // 日志没有显示时（例如欢迎页的键位设置）按未选提交取名称。
    text: () => a.text(context() ?? ({ commits: [], one: null } as unknown as Ctx)),
    icon: a.icon,
    shortcut: a.shortcut,
    context: 'log.table',
    isVisible: () => {
      const c = context();
      return !!c && useProject.getState().ready && (a.visible?.(c) ?? true);
    },
    isEnabled: () => {
      const c = context();
      return !!c && !running.has(a.id) && usable(c);
    },
    run: async () => {
      const c = context();
      if (!c || running.has(a.id)) return;
      running.add(a.id);
      try {
        await guard(() => a.text(c).replace(/…$/, ''), () => a.run(c));
      } finally {
        running.delete(a.id);
      }
    },
  };
}

export const registerCommitActions = () => registerActions(...COMMIT_ACTIONS.map(toAction));
