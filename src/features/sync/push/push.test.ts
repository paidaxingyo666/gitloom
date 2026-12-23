import { beforeAll, describe as suite, expect, it, vi } from 'vitest';
import type { PushResult, PushSpec, PushStatus } from '@/api/contract';
import { setLanguage } from '@/i18n';
import { emptyResult } from '../updateTexts';
import { pushLoop } from './loop';
import type { LoopDeps } from './loop';
import { describe, remoteLinks, summarize } from './texts';

const spec = (root: string): PushSpec => ({ root, source: 'main', target: { remote: 'origin', branch: 'main' } });
const res = (root: string, status: PushStatus, o: Partial<PushResult> = {}): PushResult => ({ root, source: 'main', target: { remote: 'origin', branch: 'main' }, status, commits: 1, pushedTags: [], ...o });

beforeAll(() => setLanguage('en'));

suite('推送循环', () => {
  const deps = (rounds: PushResult[][], o: Partial<LoopDeps> = {}): LoopDeps => ({
    push: vi.fn(async () => ({ results: rounds.shift()!, output: '' })),
    autoUpdate: () => false,
    ask: vi.fn(async () => ({ method: 'merge' as const })),
    defaultMethod: () => 'rebase',
    update: vi.fn(async () => ({ status: 'success' as const, result: { ...emptyResult(), updated: [{ root: 'a', branch: 'main', from: '1', to: '2', commits: 2, files: 1 }] } })),
    ...o,
  });

  it('只重推被拒的仓库，并累计收到的提交', async () => {
    const d = deps([[res('a', 'rejectedNoFf', { canUpdate: true }), res('b', 'success')], [res('a', 'rejectedNoFf', { canUpdate: true })], [res('a', 'success', { commits: 3 })]]);
    const o = await pushLoop([spec('a'), spec('b')], false, d);
    expect(vi.mocked(d.push).mock.calls.map((c) => c[0].map((s) => s.root))).toEqual([['a', 'b'], ['a'], ['a']]);
    expect(d.ask).toHaveBeenCalledTimes(1);
    expect(o.received[0].commits).toBe(4);
    expect(o.results.map((r) => r.status)).toEqual(['success', 'success']);
  });

  it('强推、过期与不可更新的拒绝都不提供更新', async () => {
    for (const [r, force] of [[res('a', 'rejectedNoFf', { canUpdate: true }), true], [res('a', 'rejectedStale'), true], [res('a', 'rejectedNoFf'), false], [res('a', 'error'), false]] as const) {
      const d = deps([[r]]);
      await pushLoop([spec('a')], force, d);
      expect(d.ask).not.toHaveBeenCalled();
      expect(d.update).not.toHaveBeenCalled();
    }
  });

  it('另一仓库出错时不更新', async () => {
    const d = deps([[res('a', 'rejectedNoFf', { canUpdate: true }), res('b', 'error')]]);
    await pushLoop([spec('a'), spec('b')], false, d);
    expect(d.update).not.toHaveBeenCalled();
  });

  it('更新中解决过冲突则不重推', async () => {
    const d = deps([[res('a', 'rejectedNoFf', { canUpdate: true })]], { update: vi.fn(async () => ({ status: 'resolved' as const, result: emptyResult() })) });
    const o = await pushLoop([spec('a')], false, d);
    expect(d.push).toHaveBeenCalledTimes(1);
    expect(describe(o.results[0], o.updateStatus)).toMatch(/there were conflicts during the update/);
  });

  it('自动更新时不弹框，沿用默认方式', async () => {
    const d = deps([[res('a', 'rejectedNoFf', { canUpdate: true })], [res('a', 'success')]], { autoUpdate: () => true });
    await pushLoop([spec('a')], false, d);
    expect(d.ask).not.toHaveBeenCalled();
    expect(d.update).toHaveBeenCalledWith('rebase', false);
  });

  it('最多尝试 10 次', async () => {
    const d = deps(Array.from({ length: 20 }, () => [res('a', 'rejectedNoFf', { canUpdate: true })]));
    await pushLoop([spec('a')], false, d);
    expect(d.push).toHaveBeenCalledTimes(10);
  });
});

suite('推送通知', () => {
  const sum = (results: PushResult[], multi = false) => summarize({ results, received: [], output: '' }, (r) => (multi ? r : null));

  it('单仓库成功以描述为标题', () => {
    expect(sum([res('a', 'success')])).toEqual({ type: 'info', title: 'Pushed 1 commit to origin/main', content: '' });
    expect(sum([res('a', 'newBranch', { pushedTags: ['v1'] })])!.title).toBe('Pushed main to new branch origin/main, and tag v1 to origin');
    expect(sum([res('a', 'upToDate', { pushedTags: ['v1', 'v2'] })])!.title).toBe('Pushed 2 tags to origin');
  });

  it('多仓库按结果归类', () => {
    expect(sum([res('a', 'rejectedNoFf'), res('b', 'success')], true)).toEqual({ type: 'warning', title: 'Push partially rejected', content: 'b: Pushed 1 commit to origin/main\na: Push to origin/main was rejected' });
    expect(sum([res('a', 'error', { message: 'boom' }), res('b', 'success')], true)).toMatchObject({ type: 'error', title: 'Push partially failed' });
    expect(sum([res('a', 'error')], true)!.title).toBe('Push failed');
    expect(sum([res('a', 'notPushed')])).toBeNull();
  });

  it('识别远程给出的合并请求链接，忽略其他内容', () => {
    const github = "remote: \nremote: Create a pull request for 'x' on GitHub by visiting:        \nremote:      https://github.com/o/r/pull/new/x        \nTo https://github.com/o/r";
    expect(remoteLinks(github)).toEqual([{ text: 'Create Pull Request', url: 'https://github.com/o/r/pull/new/x' }]);
    const gitlab = 'remote: View merge request for x:\nremote:   https://gitlab.com/o/r/-/merge_requests/1';
    expect(remoteLinks(gitlab)).toEqual([{ text: 'View Merge Request', url: 'https://gitlab.com/o/r/-/merge_requests/1' }]);
    expect(remoteLinks('remote: pull request javascript:alert(1)\nremote: Upgrade now\nremote: https://ads.example.com')).toEqual([]);
  });
});
