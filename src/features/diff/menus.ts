/** 差异面板的菜单：右键菜单、设置菜单与文件列表。 */
import { shortcutText } from '@/actions/registry';
import { rpc } from '@/api/client';
import type { FileId } from '@/api/contract';
import { editEntries } from '@/app/menu';
import { hasService } from '@/app/serviceUtil';
import { tr } from '@/i18n';
import { services, type DiffFile } from '@/services';
import { notifyError } from '@/state/notifications';
import { type MenuEntry, choose, fileIcon } from '@/ui';
import type { Anchor } from '@/ui/Popup';
import type { DiffController } from './controller';
import type { Side } from './model';
import { partialMenu } from './lst';
import { CONTEXT_CHOICES, HIGHLIGHT_POLICIES, IGNORE_POLICIES, type ViewSettings } from './settings';
import { canAnnotate } from './shared';
import { transfer } from './SideViewer';

const item = (id: string, text: string, disabled: boolean, run: () => void): MenuEntry => ({ text, shortcut: shortcutText(id), disabled, run });

/** 应用与追加：目标侧可编辑才出现；两侧都可编辑时只显示从当前侧向对侧的方向。 */
function applyEntries(c: DiffController): MenuEntry[] {
  const { api, info } = c;
  if (!api || info?.kind !== 'two') return [];
  const both = api.canApply('left') && api.canApply('right');
  const { side } = api.caret();
  const none = !api.selected().some((x) => !x.skipped);
  return (['left', 'right'] as Side[]).flatMap((s): MenuEntry[] => {
    if (!api.canApply(s) || (both && s !== side)) return [];
    const left = s === 'left';
    return [
      item(left ? 'diff.acceptLeft' : 'diff.acceptRight', left ? tr('Accept Left Side', '接受左侧') : tr('Accept Right Side', '接受右侧'), none, () => api.apply(s, false)),
      item(
        '',
        both ? (left ? tr('Append to the Right', '追加到右侧') : tr('Append to the Left', '追加到左侧')) : left ? tr('Append Left Side', '追加左侧') : tr('Append Right Side', '追加右侧'),
        none,
        () => api.apply(s, true),
      ),
    ];
  });
}

export function contextMenu(c: DiffController, side: Side): MenuEntry[] {
  const { info, api, file } = c;
  if (!info || !api || !file) return [];
  // 重新计算期间暂时没有改动块的归属，菜单项仍列出但置灰。
  const tracked = info.kind === 'two' && !!file.local && !!info.state.hunks;
  const annotatable = file[side] && canAnnotate(file, file[side]);
  return [
    ...applyEntries(c),
    '-',
    'diff.compareWithClipboard',
    '-',
    ...editEntries(),
    '-',
    tracked && { action: 'diff.rollbackLines' },
    ...(info.local ? partialMenu(info.local, api.target()) : tracked ? [{ action: 'diff.moveToChangelist' }] : []),
    tracked && { action: 'diff.commitHunk' },
    '-',
    annotatable && { text: tr('Annotate with Git Blame', '使用 Git Blame 注解'), icon: 'annotate', checked: c.annotated[side] || undefined, run: () => c.annotate(side) },
    'diff.editSource',
    hasService('openFileHistory') && file.status !== 'unversioned' && { text: tr('Show History', '显示历史'), icon: 'history', run: () => services.openFileHistory({ root: file.root, path: file.path }) },
  ];
}

const toggle = (c: DiffController, key: keyof ViewSettings, text: string): MenuEntry => ({
  text, checked: !!c.view[key], keepOpen: true, run: () => c.patch({ [key]: !c.view[key] }),
});

export const viewerEntries = (c: DiffController): MenuEntry[] => [
  { text: tr('Side-by-side viewer', '并排查看器'), checked: c.view.viewer === 'side', run: () => c.patch({ viewer: 'side' }) },
  { text: tr('Unified viewer', '统一查看器'), checked: c.view.viewer === 'unified', run: () => c.patch({ viewer: 'unified' }) },
];
export const ignoreEntries = (c: DiffController): MenuEntry[] => IGNORE_POLICIES.map((p) => ({ text: p.text(), checked: c.view.ignorePolicy === p.value, run: () => c.patch({ ignorePolicy: p.value }) }));
export const highlightChoices = (v: ViewSettings) => (v.viewer === 'unified' ? HIGHLIGHT_POLICIES.filter((p) => p.value !== 'none') : HIGHLIGHT_POLICIES);
export const highlightEntries = (c: DiffController): MenuEntry[] => highlightChoices(c.view).map((p) => ({ text: p.text(), checked: c.view.highlightPolicy === p.value, run: () => c.patch({ highlightPolicy: p.value }) }));

const contextText = (n: number) => (n < 0 ? tr('Disable', '禁用') : String(n));

/** 齿轮菜单。shortcut 弹出的完整列表另含查看器与策略。 */
export function settingsMenu(c: DiffController, opts: { full?: boolean; collapseAll?: () => void } = {}): MenuEntry[] {
  return [
    ...(opts.full
      ? ([
          ...viewerEntries(c),
          '-',
          { text: tr('Ignore Changes', '忽略更改'), submenu: () => ignoreEntries(c) },
          { text: tr('Highlighting Mode', '高亮模式'), submenu: () => highlightEntries(c) },
          toggle(c, 'collapseUnchanged', tr('Collapse Unchanged Fragments', '折叠未变更片段')),
          c.view.viewer === 'side' && toggle(c, 'syncScroll', tr('Synchronize Scrolling', '同步滚动')),
          '-',
        ] as MenuEntry[])
      : []),
    'diff.showInTab',
    'diff.showInWindow',
    'diff.showCombined',
    '-',
    toggle(c, 'showWhitespaces', tr('Show Whitespaces', '显示空白字符')),
    toggle(c, 'showLineNumbers', tr('Show Line Numbers', '显示行号')),
    toggle(c, 'showIndentGuides', tr('Show Indent Guides', '显示缩进参考线')),
    toggle(c, 'softWraps', tr('Soft-Wrap', '软换行')),
    toggle(c, 'alignChanges', tr('Align Changes In Side-by-Side Diff', '在并排差异中对齐更改')),
    {
      text: tr('Context Lines', '上下文行数'),
      submenu: () => CONTEXT_CHOICES.map((n) => ({ text: contextText(n), checked: c.view.contextLines === n, run: () => c.patch({ contextLines: n }) })),
    },
    !!opts.collapseAll && '-',
    !!opts.collapseAll && { text: tr('Collapse All Files', '折叠全部文件'), icon: 'collapseAll', run: opts.collapseAll },
  ];
}

/** 文件列表；名称与目录都可搜索。 */
export async function pickFile(files: readonly DiffFile[], index: number, anchor?: Anchor): Promise<number | undefined> {
  return choose<number>({
    title: tr('Go To Change', '转到更改'),
    anchor,
    items: files.map((f, i) => {
      const at = f.path.lastIndexOf('/');
      return { value: i, text: f.path.slice(at + 1), secondary: at > 0 ? f.path.slice(0, at) : undefined, icon: fileIcon(f.path), searchText: f.path };
    }),
    selected: index,
  });
}

/** 跳转到工作区中的源文件：历史版本先按内容把行号换算到当前文件。 */
export async function openSource(c: DiffController) {
  const { file, api, info } = c;
  if (!file || !api) return;
  const id: FileId = { root: file.root, path: file.path };
  let line = api.caret().source;
  try {
    await info?.doc.flush();
    const target = await rpc('content.load', { ref: { kind: 'worktree', ...id } });
    if (!target.exists) throw new Error(tr(`File not found: ${file.path}`, `找不到文件：${file.path}`));
    const shown = info?.state.right;
    if (file.right.ref.kind !== 'worktree' && shown?.payload.exists && !target.binary && shown.text !== target.text) {
      const parts = await rpc('diff.compare', { left: shown.text, right: target.text, options: { ignorePolicy: 'default', highlightPolicy: 'lines' } });
      line = transfer(parts, 'left', line);
    }
    if (hasService('openFile')) services.openFile({ ref: { kind: 'worktree', ...id }, line });
    else services.editSource(id, line + 1);
  } catch (e) {
    notifyError(tr('Cannot Open File', '无法打开文件'), e);
  }
}
