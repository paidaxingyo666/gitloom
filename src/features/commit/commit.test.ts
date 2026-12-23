import { describe, expect, it, vi } from 'vitest';
import type { ChangeHunk, ChangesSnapshot, CommitWarning, LocalChange, StageStatus } from '@/api/contract';

vi.mock('@/i18n', async (load) => ({ ...(await load<object>()), tr: (en: string) => en }));

import { isAutosquash, matchTarget } from './autosquash';
import { toFailures } from './checks';
import { oneLine, uniqueName } from './common';
import { autosquashOptions, fileOptions } from './completion';
import { buildGroups, countLegend } from './groups';
import { changeKey, includeForCommit, reconcileInclusion, toCommitItems, type PartialSelection } from './inclusion';
import { collapse, intersect, linesState, normalizeRanges, rebaseLines, remapLines, subtract, toggleLines } from './lines';
import { currentList, pickMessage } from './message';
import { dateInput, gitDate, isValidAuthor, parseDateInput } from './options';
import { stagePlan } from './stage/store';

const R = '/r';
const change = (path: string, status: LocalChange['status'] = 'modified', extra: Partial<LocalChange> = {}): LocalChange => ({ root: R, path, status, ...extra });
const snap = (lists: Record<string, LocalChange[]>, o: Partial<ChangesSnapshot> = {}): ChangesSnapshot => ({
  version: 1,
  changelists: Object.entries(lists).map(([id, changes], i) => ({ id, name: id, comment: '', active: i === 0, changes })),
  unversioned: [],
  unversionedTotal: 0,
  ignored: [],
  conflicts: [],
  ...o,
});
const key = (list: string, path: string) => changeKey(list, { root: R, path });
const hunk = (base: [number, number], work: [number, number], changelistId = 'a'): ChangeHunk => ({ base, work, changelistId });

describe('行区间', () => {
  it('归并、相交、相减', () => {
    expect(normalizeRanges([[5, 6], [1, 3], [3, 4], [2, 2]])).toEqual([[1, 4], [5, 6]]);
    expect(intersect([[0, 5], [8, 10]], [[3, 9]])).toEqual([[3, 5], [8, 9]]);
    expect(subtract([[0, 10]], [[2, 3], [5, 7]])).toEqual([[0, 2], [3, 5], [7, 10]]);
  });

  const hunks = [hunk([1, 2], [1, 2]), hunk([10, 10], [10, 13])];
  it('块级勾选收敛为 all / none', () => {
    const one = toggleLines('none', hunks, { base: [[1, 2]], work: [[1, 2]] }, true);
    expect(one).toEqual({ base: [[1, 2]], work: [[1, 2]] });
    expect(linesState(one, hunks[0])).toBe('on');
    expect(linesState(one, hunks[1])).toBe('off');
    expect(toggleLines(one, hunks, { base: [], work: [[10, 13]] }, true)).toBe('all');
    expect(toggleLines(one, hunks, { base: [[1, 2]], work: [[1, 2]] }, false)).toBe('none');
  });
  it('行级勾选得到半选，区间外的行被裁掉', () => {
    const s = toggleLines('none', hunks, { base: [], work: [[11, 20]] }, true);
    expect(s).toEqual({ base: [], work: [[11, 13]] });
    expect(linesState(s, hunks[1])).toBe('mixed');
    expect(collapse({ base: [], work: [[50, 60]] }, hunks)).toBe('none');
  });
  it('外部编辑后：未触及的块平移，触及的块按原勾选整块处理', () => {
    // 文件开头插入两行，形成新块。
    const moved = [hunk([0, 0], [0, 2]), hunk([1, 2], [3, 4]), hunk([10, 10], [12, 15])];
    expect(remapLines({ base: [], work: [[11, 12]] }, [{ left: [0, 0], right: [0, 2] }], moved)).toEqual({ base: [], work: [[13, 14]] });
    // 部分勾选的块自身被编辑：整块勾选。
    const edited = [hunk([1, 2], [1, 2]), hunk([10, 10], [10, 14])];
    expect(remapLines({ base: [], work: [[11, 12]] }, [{ left: [12, 12], right: [12, 13] }], edited)).toEqual({ base: [], work: [[10, 14]] });
  });
});

describe('勾选', () => {
  const none = { included: new Set<string>(), partial: new Map<string, PartialSelection>(), known: new Set<string>() };
  it('新出现的改动不勾选，消失的移除', () => {
    const s = reconcileInclusion({ ...none, included: new Set([key('a', 'x'), key('a', 'gone')]) }, snap({ a: [change('x'), change('new')] }), snap({ a: [change('x'), change('gone')] }));
    expect([...s.included]).toEqual([key('a', 'x')]);
  });
  it('移到别的列表、加入版本控制后沿用勾选', () => {
    const moved = reconcileInclusion({ ...none, included: new Set([key('a', 'x')]) }, snap({ a: [], b: [change('x')] }), snap({ a: [change('x')], b: [] }));
    expect([...moved.included]).toEqual([key('b', 'x')]);
    const added = reconcileInclusion({ ...none, included: new Set([key('', 'n')]) }, snap({ a: [change('n', 'added')] }), snap({ a: [] }, { unversioned: [{ root: R, path: 'n' }] }));
    expect([...added.included]).toEqual([key('a', 'n')]);
  });
  it('已解决的冲突总是计入', () => {
    const s = reconcileInclusion(none, snap({ a: [change('x')] }, { resolved: [{ root: R, path: 'x' }] }), null);
    expect([...s.included]).toEqual([key('a', 'x')]);
  });
  it('Commit 动作：首次全选；取消过的不勾回；勾选集为空时重新全选', () => {
    const s = snap({ a: [change('x'), change('y')], b: [change('z')] });
    expect(includeForCommit(none, s).size).toBe(2);
    const known = new Set([`${R}\u0000x`, `${R}\u0000y`]);
    expect([...includeForCommit({ ...none, included: new Set([key('a', 'x')]), known }, s)]).toEqual([key('a', 'x')]);
    expect(includeForCommit({ ...none, known }, s).size).toBe(2);
    expect([...includeForCommit({ ...none, included: new Set([key('b', 'z')]) }, s)]).toEqual([key('b', 'z')]);
  });
  it('文件分属两个列表时只提交所选列表的行', () => {
    const s = snap({ a: [change('x', 'modified', { partial: true })], b: [change('x', 'modified', { partial: true })] });
    const info = { hunks: [hunk([1, 2], [1, 2], 'a'), hunk([5, 6], [5, 6], 'b')], workHash: 'h' };
    const items = (keys: string[]) => toCommitItems(s, { included: new Set(keys), partial: new Map() }, () => info);
    expect(items([key('a', 'x')])).toEqual([{ root: R, path: 'x', selection: { base: [[1, 2]], work: [[1, 2]], workHash: 'h' } }]);
    expect(items([key('a', 'x'), key('b', 'x')])).toEqual([{ root: R, path: 'x' }]);
  });
  it('重命名带上旧路径，未跟踪文件也能提交', () => {
    const s = snap({ a: [change('n', 'renamed', { oldPath: 'o' })] }, { unversioned: [{ root: R, path: 'u' }] });
    expect(toCommitItems(s, { included: new Set([key('a', 'n'), key('', 'u')]), partial: new Map() }, () => undefined)).toEqual([
      { root: R, path: 'n', oldPath: 'o' },
      { root: R, path: 'u' },
    ]);
  });
});

describe('分组与图例', () => {
  const input = { lists: true, showIgnored: true, amend: null, amendLoading: false, onResolve: () => {}, onBrowse: () => {} };
  it('冲突、列表、已解决、未跟踪、忽略各成一组（次序由树决定）', () => {
    const s = snap(
      { a: [change('x'), change('r')], b: [] },
      { conflicts: [{ root: R, path: 'c', ours: 'modified', theirs: 'modified' }], resolved: [{ root: R, path: 'r' }], unversioned: [{ root: R, path: 'u' }], unversionedTotal: 1, ignored: [{ root: R, path: 'i' }] },
    );
    const { groups } = buildGroups({ ...input, snapshot: s });
    expect(groups.map((g) => g.kind)).toEqual(['conflicts', 'activeChangelist', 'changelist', 'resolved', 'unversioned', 'ignored']);
    expect(groups.find((g) => g.kind === 'activeChangelist')!.items.map((i) => i.path)).toEqual(['x']);
  });
  it('图例只统计勾选的文件，跨列表的文件只算一次', () => {
    const s = snap({ a: [change('x'), change('n', 'added'), change('d', 'deleted')], b: [change('x')] }, { unversioned: [{ root: R, path: 'u' }] });
    const on = new Set([key('a', 'x'), key('b', 'x'), key('a', 'd'), key('', 'u')]);
    expect(countLegend(s, (k) => on.has(k))).toEqual({ added: 0, unversioned: 1, modified: 1, deleted: 1 });
  });
});

describe('提交消息', () => {
  it('来源优先级', () => {
    const list = { name: 'Feature', comment: '' };
    expect(pickMessage({ pending: 'merge', template: 't', list })).toEqual({ text: 'merge', disposable: true });
    expect(pickMessage({ pending: null, template: 't', list }).text).toBe('t');
    expect(pickMessage({ pending: null, template: null, list: { ...list, comment: 'c' } }).text).toBe('c');
    expect(pickMessage({ pending: null, template: null, list }).text).toBe('Feature');
    expect(pickMessage({ pending: null, template: null, list: { name: 'Changes', comment: '' } }).text).toBe('');
    expect(pickMessage({ pending: null, template: null, list: null, stored: 's' }).text).toBe('s');
  });
  it('当前列表取第一个勾选改动所在的列表，否则为活动列表', () => {
    const s = snap({ a: [change('x')], b: [change('y')] });
    expect(currentList(s, { included: new Set([key('b', 'y')]), partial: new Map() })?.id).toBe('b');
    expect(currentList(s, { included: new Set(), partial: new Map() })?.id).toBe('a');
  });
  it('autosquash 与文件名补全', () => {
    const list = ['Add x', 'fixup! Add x', 'Fix y'];
    expect(autosquashOptions('fixu', list)).toEqual(['fixup! Add x', 'fixup! Fix y']);
    expect(autosquashOptions('squash! fix', list)).toEqual(['squash! Fix y']);
    expect(autosquashOptions('fix', list)).toEqual([]);
    expect(autosquashOptions('fixing', list)).toEqual([]);
    expect(fileOptions('or', ['src/order.ts', 'a/Order.ts', 'b.ts'])).toEqual(['Order.ts', 'order.ts']);
  });
  it('单行显示', () => {
    expect(oneLine('a\n\nb', 20)).toBe('a⏎b');
    expect(oneLine('x'.repeat(30), 20).length).toBeLessThanOrEqual(20);
  });
});

describe('检查与选项', () => {
  it('把警告转换成面板文字', () => {
    const w: CommitWarning[] = [
      { kind: 'detachedHead', root: R, rebasing: false },
      { kind: 'largeFiles', files: [{ root: R, path: 'big', size: 60 * 1024 * 1024 }], limitMb: 50 },
      { kind: 'badFileNames', files: [{ root: R, path: 'dir/aux.txt' }, { root: R, path: 'a?b' }] },
      { kind: 'crlf', files: [{ root: R, path: 'x' }] },
    ];
    expect(toFailures(w).map((f) => f.id)).toEqual([`detached:${R}`, 'large', 'reserved', 'chars']);
  });
  it('作者格式', () => {
    expect(isValidAuthor('Bob <bob@x.com>')).toBe(true);
    expect(isValidAuthor('Bob')).toBe(false);
    expect(gitDate(0)).toMatch(/^\d{4}-\d{2}-\d{2}/);
  });
  it('列表名去重', () => expect(['N', 'N (1)']).not.toContain(uniqueName('N', ['N', 'N (1)'])));
});

describe('暂存区提交计划', () => {
  const st = (root: string, staged: string[], unstaged: string[] = []): StageStatus => ({ root, staged: staged.map((path) => ({ path, status: 'modified' })), unstaged: unstaged.map((path) => ({ path, status: 'modified' })), untracked: [], conflicts: [] });
  it('没有暂存时提交全部已跟踪改动，关闭后报错', () => {
    expect(stagePlan([st('1', [], ['a'])], new Set(), { commitAll: true, amend: false })).toMatchObject({ roots: ['1'], commitAll: true, error: null });
    expect(stagePlan([st('1', [], ['a'])], new Set(), { commitAll: false, amend: false }).error).toBe('Stage files to commit');
  });
  it('多仓库按勾选决定，一个都没选时报错', () => {
    const all = [st('1', ['a']), st('2', ['b'])];
    expect(stagePlan(all, new Set(['2']), { commitAll: true, amend: false }).roots).toEqual(['1']);
    expect(stagePlan(all, new Set(['1', '2']), { commitAll: true, amend: false }).error).toBe('Select roots to commit');
  });
  it('修正提交允许没有暂存内容', () => expect(stagePlan([st('1', [])], new Set(), { commitAll: true, amend: true })).toMatchObject({ roots: ['1'], error: null }));
});

describe('作者日期与待整理提交', () => {
  it('日期可往返，无效日期被拒', () => {
    const t = new Date(2026, 1, 3, 4, 5, 6).getTime();
    expect(dateInput(t)).toBe('2026-02-03 04:05:06');
    expect(parseDateInput(dateInput(t))).toBe(t);
    expect(parseDateInput('2026/2/3 4:05')).toBe(new Date(2026, 1, 3, 4, 5).getTime());
    expect(parseDateInput(' ')).toBeNull();
    for (const s of ['yesterday', '2026-02-30', '2026-01-01 25:00', '1960-01-01']) expect(parseDateInput(s)).toBeUndefined();
  });
  it('目标：完整标题优先于前缀，跳过其他 fixup', () => {
    const commits = [
      { hash: 'a'.repeat(40), subject: 'fixup! Add x' },
      { hash: 'b'.repeat(40), subject: 'Add x and y' },
      { hash: 'c'.repeat(40), subject: 'Add x' },
    ];
    expect(matchTarget('fixup! Add x\n\nbody', commits)).toBe(commits[2].hash);
    expect(matchTarget('squash! fixup! Add x and', commits)).toBe(commits[1].hash);
    expect(matchTarget('fixup! bbbbbbbb', commits)).toBe(commits[1].hash);
    expect(matchTarget('fixup! nope', commits)).toBeNull();
    expect(isAutosquash('fixup! ')).toBe(false);
  });
});

it('提交其中一块后，其余块的旧侧勾选随基准平移', () => {
  const before = [hunk([1, 2], [1, 4]), hunk([10, 12], [12, 12]), hunk([20, 21], [20, 21])];
  // 第一块已提交：旧侧多出两行。
  const after = [hunk([12, 14], [12, 12]), hunk([22, 23], [20, 21])];
  expect(rebaseLines({ base: [[11, 12]], work: [[20, 21]] }, before, after)).toEqual({ base: [[13, 14]], work: [[20, 21]] });
  expect(rebaseLines({ base: [[1, 2]], work: [[1, 4]] }, before, after)).toBe('none');
});
