/** 打开“比较分支”“与工作树比较”“两分支文件差异”三种视图。 */
import type { Root } from '@/api/contract';
import { tr } from '@/i18n';
import { openEditor, openGitTab } from '@/state/layout';
import { CompareBranches } from './CompareBranches';
import { FilesDiff } from './FilesDiff';
import { truncateName } from './names';
import { branchRevIn, commonCurrent } from './refs';

const cut = (s: string) => (s.length > 150 ? `${s.slice(0, 149)}…` : s);

/** 上半部为 sel 独有的提交，下半部为 other 独有的提交。 */
export function compareBranches(roots: Root[], sel: string, other: string) {
  openEditor({
    id: `compare:${roots.join('|')}:${other}..${sel}`,
    title: cut(tr(`Compare: ${sel} and ${other}`, `比较: ${sel} 与 ${other}`)),
    icon: 'branch',
    tooltip: tr(`Compare ${sel} and ${other}`, `比较 ${sel} 与 ${other}`),
    component: CompareBranches,
    props: { roots, sel, other },
  });
}

/** 工作树默认在左，分支在右。rev 为传给 git 的写法，label 为显示名。 */
export function compareWithWorktree(roots: Root[], rev: string, label = rev.replace(/^refs\/tags\//, '')) {
  const name = /^[0-9a-f]{40,64}$/.test(label) ? label.slice(0, 8) : label;
  openGitTab({
    id: `diff-worktree:${roots.join('|')}:${rev}`,
    title: tr(`Changes Between ${truncateName(name, 40)} and Current Working Tree`, `${truncateName(name, 40)} 与当前工作树之间的更改`),
    component: FilesDiff,
    props: { roots, a: { rev, label: name }, b: null, current: commonCurrent(roots) ?? 'HEAD' },
    closable: true,
  });
}

export function showFilesDiff(roots: Root[], a: string, b: string) {
  openGitTab({
    id: `diff-files:${roots.join('|')}:${a}..${b}`,
    title: tr(`Changes Between ${truncateName(a, 40)} and ${truncateName(b, 40)}`, `${truncateName(a, 40)} 与 ${truncateName(b, 40)} 之间的更改`),
    component: FilesDiff,
    props: { roots, a: { rev: branchRevIn(roots, a), label: a }, b: { rev: branchRevIn(roots, b), label: b }, current: '' },
    closable: true,
  });
}
