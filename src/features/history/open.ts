/** 打开文件标签。 */
import type { FileId } from '@/api/contract';
import type { Services } from '@/services';
import { tr } from '@/i18n';
import { closeEditor, openEditor, useLayout } from '@/state/layout';
import { getRepo, useProject } from '@/state/project';
import { fileIcon } from '@/ui';
import { FileTab } from './FileTab';
import { closeDocument, openDocument } from './fileDocument';
import { fileName } from './format';

const isHash = (rev: string) => /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(rev);
export const revText = (rev: string) => (isHash(rev) ? rev.slice(0, 8) : rev.replace(/^refs\/(heads|tags|remotes)\//, ''));

/** “仓库/目录/文件”，用于提示与状态栏。 */
export const displayPath = (f: FileId) => [getRepo(f.root)?.name, f.path].filter(Boolean).join('/');

let seq = 0;

export const openFile: Services['openFile'] = ({ ref, line, annotate }) => {
  const file: FileId = { root: ref.root, path: ref.path };
  const rev = ref.kind === 'revision' ? ref.rev : undefined;
  const id = `file:${file.root}:${file.path}${rev ? `@${rev}` : ''}`;
  const name = fileName(file.path);
  if (!rev) openDocument(file);
  const request = ++seq;
  openEditor({
    id,
    title: rev ? `${name} (${revText(rev)})` : name,
    icon: fileIcon(name),
    tooltip: rev ? `${displayPath(file)} (${tr('revision', '修订')} ${revText(rev)})` : displayPath(file),
    component: FileTab,
    props: { id, file, rev, go: line === undefined ? undefined : { line, request }, focus: request, annotate: annotate ? request : undefined },
    beforeClose: rev ? undefined : () => closeDocument(file),
  });
};

export const annotate: Services['annotate'] = (file, rev, line) => {
  const ref = rev ? ({ kind: 'revision', ...pick(file), rev } as const) : ({ kind: 'worktree', ...pick(file) } as const);
  openFile({ ref, line, annotate: true });
};
const pick = (f: FileId): FileId => ({ root: f.root, path: f.path });

/** 仓库被移除后，其中的文件标签不再有意义。 */
export function closeOrphanTabs() {
  return useProject.subscribe((s, prev) => {
    if (s.repos === prev.repos || !s.ready || !prev.ready) return;
    const roots = new Set(s.repos.map((r) => r.root));
    const gone = useLayout.getState().editors.filter((e) => e.component === FileTab && !roots.has(e.props.file.root));
    for (const t of gone) void closeEditor(t.id);
  });
}
