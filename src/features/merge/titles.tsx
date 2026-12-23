/** 左右两侧来源的标题与冲突对话框的说明文字（GitDefault/GitRebaseMergeDialogCustomizer）。 */
import type { ReactNode } from 'react';
import type { RepoState, SideTitle } from '@/api/contract';
import { tr } from '@/i18n';

export interface Titles {
  left: SideTitle;
  right: SideTitle;
  state: RepoState;
  reversed: boolean;
}

const short = (h?: string) => (h ?? '').slice(0, 8);

/** 把 `{0}` 换成加粗的参数；参数来自仓库，只作文本渲染。 */
export function rich(template: string, ...args: ReactNode[]): ReactNode {
  return template.split(/\{(\d)\}/).map((part, i) => (i % 2 ? <b key={i}>{args[Number(part)]}</b> : part));
}

export function sideText(t: SideTitle, side: 'left' | 'right'): ReactNode {
  const name = t.branch ?? short(t.hash);
  switch (t.kind) {
    case 'branch':
    case 'commit':
      return rich(tr('Changes from {0}', '来自 {0} 的更改'), name);
    case 'rebaseCommit':
      return t.branch ? rich(tr('Rebasing {0} from {1}', '正在变基 {1} 中的 {0}'), short(t.hash), t.branch) : rich(tr('Rebasing {0}', '正在变基 {0}'), short(t.hash));
    case 'rebaseOnto':
      return t.branch ? rich(tr('Already rebased commits and commits from {0}', '已变基的提交及来自 {0} 的提交'), t.branch) : tr('Already rebased commits', '已变基的提交');
    case 'cherryPick':
      return rich(tr('Changes from cherry-pick {0}', '来自挑选提交 {0} 的更改'), short(t.hash));
    case 'revert':
      return rich(tr('Changes from revert {0}', '来自还原提交 {0} 的更改'), short(t.hash));
    case 'stash':
      return tr('Your uncommitted changes', '你未提交的更改');
    case 'patch':
      return t.hash ? rich(tr('Changes from patch {0}', '来自补丁 {0} 的更改'), short(t.hash)) : tr('Changes from patch', '来自补丁的更改');
    case 'local':
      return tr('Local Changes', '本地更改');
    default:
      return side === 'left' ? tr('Your version', '你的版本') : tr('Changes from server', '来自服务器的更改');
  }
}

export const hasDetails = (t: SideTitle | null | undefined) => !!t && (!!t.range || !!t.hash);

/** 提交信息的前三行，更长时以省略号结束。 */
export function messageHead(message: string): string {
  const lines = message.trim().split('\n');
  return lines.length > 3 ? `${lines.slice(0, 3).join('\n')}…` : lines.join('\n');
}

const same = <T,>(list: readonly T[]) => list.every((x) => x === list[0]);
const nameOf = (t: SideTitle) => t.branch ?? short(t.hash);

function withMessage(head: ReactNode, t: SideTitle): ReactNode {
  const message = messageHead(t.message ?? t.subject ?? '');
  return (
    <>
      <div>{head}</div>
      {message && <div className="mrg-message">{message}</div>}
    </>
  );
}

/** 多个仓库各自的来源可能不同；一致时才写出名字。 */
export function describe(list: readonly Titles[]): ReactNode {
  if (!list.length) return null;
  const [t] = list;
  if (!same(list.map((x) => x.state)) || !same(list.map((x) => x.left.kind)) || !same(list.map((x) => x.right.kind))) return tr('Resolve conflicts in several repositories', '解决多个仓库中的冲突');
  const mine = same(list.map((x) => nameOf(x.left))) ? nameOf(t.left) : null;
  const theirs = same(list.map((x) => nameOf(x.right))) ? nameOf(t.right) : null;

  if (t.left.kind === 'rebaseCommit') {
    if (list.length > 1) {
      const [from, onto] = [same(list.map((x) => x.left.branch)) && t.left.branch, same(list.map((x) => x.right.branch)) && t.right.branch];
      if (from && onto) return rich(tr('Rebasing branch {0} onto branch {1}', '正在将分支 {0} 变基到分支 {1}'), from, onto);
      if (from) return rich(tr('Rebasing branch {0} onto diverging branches', '正在将分支 {0} 变基到不同的分支'), from);
      return onto ? rich(tr('Rebasing diverging branches onto branch {0}', '正在将不同的分支变基到分支 {0}'), onto) : tr('Rebasing diverging branches', '正在变基不同的分支');
    }
    const [hash, author, onto] = [short(t.left.hash), t.left.author?.name ?? '', short(t.right.hash)];
    const commit: [string, string] = author ? [' Current commit {3} made by {4}:', '当前提交 {3}，作者 {4}：'] : [' Current commit {3}:', '当前提交 {3}：'];
    const head = t.left.branch
      ? t.right.branch
        ? rich(tr(`Rebasing branch {0} onto branch {1}, revision {2}.${commit[0]}`, `正在将分支 {0} 变基到分支 {1}（版本 {2}）。${commit[1]}`), t.left.branch, t.right.branch, onto, hash, author)
        : rich(tr(`Rebasing branch {0} onto {2}.${commit[0]}`, `正在将分支 {0} 变基到 {2}。${commit[1]}`), t.left.branch, null, onto, hash, author)
      : rich(tr(`Rebasing onto {2}.${commit[0]}`, `正在变基到 {2}。${commit[1]}`), null, null, t.right.branch ?? onto, hash, author);
    return withMessage(head, t.left);
  }
  if (t.right.kind === 'cherryPick' || t.right.kind === 'revert') {
    if (list.length > 1 && !theirs) return t.right.kind === 'revert' ? tr('Conflicts during reverting commits', '还原提交时发生冲突') : tr('Conflicts during cherry-picking commits', '挑选提交时发生冲突');
    const args = [short(t.right.hash), t.right.author?.name ?? ''];
    const head = t.right.kind === 'revert' ? tr('Conflicts during reverting commit {0} made by {1}', '还原提交 {0}（作者 {1}）时发生冲突') : tr('Conflicts during cherry-picking commit {0} made by {1}', '挑选提交 {0}（作者 {1}）时发生冲突');
    return withMessage(rich(head, ...args), t.right);
  }
  if (t.left.kind === 'patch') return withMessage(t.left.author ? rich(tr('Conflicts during applying patch made by {0}', '应用 {0} 的补丁时发生冲突'), t.left.author.name) : tr('Conflicts during applying patch', '应用补丁时发生冲突'), t.left);
  if (t.left.kind === 'stash') return theirs ? rich(tr('Your uncommitted changes have conflicts with files from {0}', '你未提交的更改与 {0} 中的文件冲突'), theirs) : tr('Your uncommitted changes have conflicts', '你未提交的更改存在冲突');
  if (t.state === 'merging') {
    const word = (x: SideTitle, n: string): [string, string] => (x.kind === 'commit' ? [`commit ${n}`, `提交 ${n}`] : [`branch ${n}`, `分支 ${n}`]);
    const [a, b] = [word(t.right, '{0}'), word(t.left, '{1}')];
    if (theirs && mine) return rich(tr(`Merging ${a[0]} into ${b[0]}`, `正在将${a[1]} 合并到${b[1]}`), theirs, mine);
    if (theirs) return rich(tr(`Merging ${a[0]} into diverging branches`, `正在将${a[1]} 合并到不同的分支`), theirs);
    return mine ? rich(tr(`Merging diverging branches into ${b[0]}`, `正在将不同的分支合并到${b[1]}`), null, mine) : tr('Merging diverging branches', '正在合并不同的分支');
  }
  return tr('Local changes have conflicts with the changes being applied', '本地更改与正在应用的更改冲突');
}

/** 表头 `Yours (main)` / `Theirs (feature)`；来源不一致或没有名字时只写 Yours / Theirs。 */
export function columnTitle(list: readonly Titles[], side: 'left' | 'right'): string {
  const names = list.map((x) => x[side].branch ?? (x[side].kind === 'commit' ? short(x[side].hash) : ''));
  const name = names.length && same(names) ? names[0] : '';
  const base = side === 'left' ? tr('Yours', '你的') : tr('Theirs', '他们的');
  return name ? tr(`${base} (${name})`, `${base}（${name}）`) : base;
}
