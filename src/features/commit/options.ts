/** 本次提交的选项：作者、日期、是否运行 hook。作者与日期按 changelist 保存，提交成功后清除。 */
import { create } from 'zustand';
import type { CommitOptions, Person } from '@/api/contract';
import { useProject } from '@/state/project';
import { getSettings, setUiState } from '@/state/settings';
import { formatDate, formatTime } from '@/features/log/format';
import { useCommitInfo, useMessage } from './message';

export interface AuthorInfo {
  /** "Name <mail>"，空串为当前用户。 */
  author: string;
  /** 毫秒；null 为提交时刻。 */
  date: number | null;
}

const NONE: AuthorInfo = { author: '', date: null };

export const useOptions = create<{ authors: Record<string, AuthorInfo>; runHooks: boolean }>(() => ({ authors: {}, runHooks: true }));

const keyOf = (listId: string | null) => listId ?? '';
export const getAuthor = (): AuthorInfo => useOptions.getState().authors[keyOf(useMessage.getState().listId)] ?? NONE;
export function setAuthor(v: AuthorInfo) {
  const author = normalizeAuthor(v.author);
  useOptions.setState((s) => ({ authors: { ...s.authors, [keyOf(useMessage.getState().listId)]: { ...v, author } } }));
}
export function useAuthor(): AuthorInfo {
  const key = keyOf(useMessage((s) => s.listId));
  return useOptions((s) => s.authors[key]) ?? NONE;
}

export const authorText = (p: Person) => `${p.name} <${p.email}>`;
export const isValidAuthor = (s: string) => /^[^<>\r\n]*\S[^<>\r\n]*<[^<>\r\n]*>$/.test(s.trim());

/** 与当前用户相同视为没有设置。 */
function normalizeAuthor(s: string): string {
  const v = s.trim();
  const me = useCommitInfo.getState().info?.roots.every((r) => r.identity && authorText(r.identity) === v);
  return me ? '' : v;
}

export const dateText = (ms: number) => `${formatDate(ms)} ${formatTime(ms)}`;

/** 编辑用的固定格式，与界面语言无关。 */
export function dateInput(ms: number | null): string {
  return ms === null ? '' : gitDate(ms).slice(0, 19);
}
/** 解析本地时间；空串为 null（提交时刻），无法识别返回 undefined。 */
export function parseDateInput(s: string): number | null | undefined {
  const v = s.trim();
  if (!v) return null;
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(v);
  if (!m) return undefined;
  const [y, mo, d, h, mi, se] = m.slice(1).map((x) => Number(x ?? 0));
  const t = new Date(y, mo - 1, d, h, mi, se);
  // 2 月 30 日这类会被自动进位，视为无效；git 不接受 1970 年以前的时间。
  return t.getMonth() === mo - 1 && t.getDate() === d && t.getHours() === h && t.getMinutes() === mi && t.getSeconds() === se && t.getTime() >= 0 ? t.getTime() : undefined;
}

const pad = (n: number) => String(n).padStart(2, '0');
/** git 可识别的本地时间，带时区。 */
export function gitDate(ms: number): string {
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const zone = `${off < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(off) / 60))}${pad(Math.abs(off) % 60)}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${zone}`;
}

export function commitOptions(amend: boolean, amendCommit: string | undefined): CommitOptions {
  const { commit, git } = getSettings();
  const a = getAuthor();
  return {
    amend,
    signOff: commit.signOff,
    gpgSign: commit.gpgSign ? commit.gpgKey : null,
    noVerify: !git.runHooks || !useOptions.getState().runHooks,
    ...(a.author ? { author: a.author } : null),
    ...(a.date !== null ? { date: gitDate(a.date) } : null),
    ...(amendCommit ? { amendCommit } : null),
  };
}

/** 一次性选项：提交成功或失败后都恢复；作者与日期只在成功后清除。 */
export function resetOptions(success: boolean) {
  useOptions.setState((s) => (success ? { runHooks: true, authors: { ...s.authors, [keyOf(useMessage.getState().listId)]: NONE } } : { ...s, runHooks: true }));
}

// 随变更列表保留到提交成功为止，重启应用后仍在。
const storeKey = (project: string) => `commit.authors.${project}`;

export function initOptions() {
  // 设置里值为 null 的键会被丢弃，读取时补回。
  const load = (project?: string) => {
    const saved = (project && (getSettings().ui[storeKey(project)] as Record<string, Partial<AuthorInfo>> | null)) || {};
    useOptions.setState({ authors: Object.fromEntries(Object.entries(saved).map(([k, a]) => [k, { ...NONE, ...a }])), runHooks: true });
  };
  load(useProject.getState().project?.id);
  useProject.subscribe((s, prev) => s.project?.id !== prev.project?.id && load(s.project?.id));
  const save = () => {
    const project = useProject.getState().project?.id;
    // 修正与提交期间作者是临时的，结束后再存。
    if (!project || useMessage.getState().frozen) return;
    const set = Object.entries(useOptions.getState().authors)
      .filter(([, a]) => a.author || a.date !== null)
      .map(([k, a]) => [k, { author: a.author, ...(a.date === null ? null : { date: a.date }) }] as const);
    const next = set.length ? Object.fromEntries(set) : undefined;
    if (JSON.stringify(next) !== JSON.stringify(getSettings().ui[storeKey(project)] ?? undefined)) setUiState(storeKey(project), next);
  };
  useOptions.subscribe((s, prev) => s.authors !== prev.authors && save());
  useMessage.subscribe((s, prev) => s.frozen !== prev.frozen && save());
}
