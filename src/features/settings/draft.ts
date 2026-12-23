/** 设置对话框的草稿：Apply / OK 才写入，Cancel 丢弃。放在 store 中，切换语言导致界面重新挂载时不会丢失。 */
import { create } from 'zustand';
import { rpc } from '@/api/client';
import type { DeepPartial, Settings } from '@/api/contract';
import { withTrust } from '@/app/repoTrust';
import { ignoreRoots } from '@/app/rootWatch';
import { useProject } from '@/state/project';
import { getSettings, patchSettings, setUiState } from '@/state/settings';

export interface Mappings {
  auto: boolean;
  roots: string[];
}

interface State {
  base: Settings;
  draft: Settings;
  baseMappings: Mappings | null;
  mappings: Mappings | null;
  /** 应用时要清除的“不再询问”键。 */
  forget: string[];
  /** 字段路径 → 错误文字；非空时不能应用。 */
  errors: Record<string, string>;
}

export const useDraft = create<State>(() => ({ base: null!, draft: null!, baseMappings: null, mappings: null, forget: [], errors: {} }));

/** 由各功能自行读写、同时也出现在设置页里的界面状态及其默认值；其余 ui 键不经过草稿。 */
const UI_DEFAULTS = {
  'commit.showMargin': true,
  'commit.wrapOnTyping': false,
  'sync.checkIncoming': true,
  'sync.updatePaths': [],
  'shelf.removeApplied': false,
  'log.diffPreviewRight': false,
  'vcs.history.showDetails': false,
  'vcs.history.showDiffPreview': true,
  'vcs.history.diffPreviewAtBottom': false,
  'shell.projectColors': true,
  'keymap.mac': '',
  'keymap.win': '',
};
type Section = Exclude<keyof Settings, 'ui'>;
export type FieldPath = { [S in Section]: `${S}.${Extract<keyof Settings[S], string>}` }[Section] | `ui.${keyof typeof UI_DEFAULTS}`;

/** ui 下的键自身含有点号，只在第一个点处拆分。 */
const split = (path: string): [keyof Settings, string] => {
  const i = path.indexOf('.');
  return [path.slice(0, i) as keyof Settings, path.slice(i + 1)];
};

export function getPath(s: Settings, path: FieldPath): any {
  const [sec, key] = split(path);
  return (s[sec] as any)[key] ?? (sec === 'ui' ? UI_DEFAULTS[key as keyof typeof UI_DEFAULTS] : undefined);
}

export function setDraft(path: FieldPath, value: unknown) {
  const [sec, key] = split(path);
  useDraft.setState((s) => ({ draft: { ...s.draft, [sec]: { ...s.draft[sec], [key]: value } } }));
}

export function setError(path: string, error: string | null) {
  useDraft.setState((s) => {
    if ((s.errors[path] ?? null) === error) return s;
    const errors = { ...s.errors };
    if (error) errors[path] = error;
    else delete errors[path];
    return { errors };
  });
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** 只包含改动字段的补丁；ui 中只有设置页涉及的键在此列，其余由界面各处自行保存。 */
export function diffSettings(base: Settings, draft: Settings): DeepPartial<Settings> {
  const out: any = {};
  for (const sec of Object.keys(draft) as (keyof Settings)[]) {
    for (const [k, v] of Object.entries(draft[sec])) if ((sec !== 'ui' || k in UI_DEFAULTS) && !same(v, (base[sec] as any)[k])) (out[sec] ??= {})[k] = v;
  }
  return out;
}

export const isPathModified = (s: State, path: string) => {
  return !same(getPath(s.base, path as FieldPath), getPath(s.draft, path as FieldPath));
};
export const mappingsModified = (s: State) => !same(s.baseMappings, s.mappings);
export const isModified = (s: State) => Object.keys(diffSettings(s.base, s.draft)).length > 0 || mappingsModified(s) || s.forget.length > 0;

function currentMappings(): Mappings | null {
  const p = useProject.getState().project;
  return p && { auto: !p.manualRoots, roots: [...p.roots, ...(p.invalidRoots ?? []).filter((r) => !p.roots.includes(r))] };
}

export function resetDraft() {
  const s = getSettings();
  const m = currentMappings();
  useDraft.setState({ base: s, draft: s, baseMappings: m, mappings: m, forget: [], errors: {} });
}

/** 写入全部改动；失败时抛出，草稿保持不变。 */
export async function applyDraft() {
  const s = useDraft.getState();
  const project = useProject.getState().project;
  const patch = diffSettings(s.base, s.draft);
  if (Object.keys(patch).length) await patchSettings(patch);
  s.forget.forEach((k) => setUiState(k, undefined));
  useDraft.setState({ base: s.draft, forget: [] });
  if (project && s.mappings && mappingsModified(s)) {
    // 从映射中移除即表示不想管理它，之后不再提示“发现仓库”。
    const roots = s.mappings.auto ? [] : s.mappings.roots;
    ignoreRoots(project, s.mappings.auto ? [] : [...project.roots, ...(project.unregisteredRoots ?? [])].filter((r) => !roots.includes(r)), roots);
    const info = await withTrust(() => rpc('project.setRoots', { project: project.id, roots }));
    if (useProject.getState().project?.id === info.id) useProject.setState({ project: info });
    const m = currentMappings();
    useDraft.setState({ baseMappings: m, mappings: m });
  }
}
