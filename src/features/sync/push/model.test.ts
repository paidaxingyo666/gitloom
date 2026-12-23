import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PushPreview, RepoInfo } from '@/api/contract';
import { setLanguage } from '@/i18n';
import { cleanBranch, finishBranch, offersUpstream, pushBlocked, PushModel, prohibited, specsOf } from './model';

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('@/api/client', () => ({ rpc, toRpcError: (e: unknown) => e }));

const repo = (root: string, o: Partial<RepoInfo> = {}) => ({ root, name: root, fresh: false, branch: 'main', ...o }) as RepoInfo;
const preview = (root: string, o: Partial<PushPreview> = {}): PushPreview => ({ root, source: 'main', target: { remote: 'origin', branch: 'main' }, newBranch: false, protected: false, commits: [], totalCommits: 0, isUpstream: true, ...o });
const commit = { hash: 'c' } as never;
const flush = () => new Promise((r) => setTimeout(r));

beforeAll(() => setLanguage('en'));
beforeEach(() => void rpc.mockReset());

describe('PushModel', () => {
  it('单仓库没有新提交也能推送；空仓库不能', async () => {
    rpc.mockResolvedValue(preview('a'));
    const m = new PushModel([repo('a')], { checked: ['a'] });
    expect(pushBlocked(m.use.getState())).toMatch(/Loading/);
    m.start();
    await flush();
    expect(pushBlocked(m.use.getState())).toBeNull();
    expect(pushBlocked(new PushModel([repo('b', { fresh: true })], { checked: ['b'] }).use.getState())).not.toBeNull();
  });

  it('多仓库时没有新提交的自动取消勾选', async () => {
    rpc.mockImplementation(async (_c, a) => preview(a.root, a.root === 'a' ? { commits: [commit] } : a.root === 'c' ? { newBranch: true } : {}));
    const m = new PushModel([repo('a'), repo('b'), repo('c')], { checked: ['a', 'b', 'c'] });
    m.start();
    await flush();
    expect(m.use.getState().rows.map((r) => r.checked)).toEqual([true, false, true]);
    expect(specsOf(m.use.getState()).map((s) => s.root)).toEqual(['a', 'c']);
  });

  it('改目标后可选择设为上游，且丢弃过期的响应', async () => {
    rpc.mockResolvedValueOnce(preview('a'));
    const m = new PushModel([repo('a')], { checked: ['a'] });
    m.start();
    await flush();
    let slow!: (p: PushPreview) => void;
    rpc.mockImplementationOnce(() => new Promise((r) => (slow = r)));
    rpc.mockResolvedValueOnce(preview('a', { target: { remote: 'origin', branch: 'y' }, isUpstream: false, protected: true }));
    m.edit(['a']);
    m.commitEdit('a', 'x', false);
    m.commitEdit('a', 'y', true);
    await flush();
    slow(preview('a', { target: { remote: 'origin', branch: 'x' } }));
    await flush();
    expect(m.row('a').target!.branch).toBe('y');
    expect(offersUpstream(m.row('a'))).toBe(true);
    expect(specsOf(m.use.getState())[0].setUpstream).toBe(true);
    expect(prohibited(m.use.getState())?.branch).toBe('y');
  });
});

describe('分支名清理', () => {
  it('键入时替换非法字符，结束时去掉非法结尾', () => {
    expect(cleanBranch('a b~c:d')).toBe('a_b_c_d');
    expect(cleanBranch('-x//y..z')).toBe('x/y.z');
    expect(cleanBranch('feature/')).toBe('feature/');
    expect(finishBranch('feature/x.lock/')).toBe('feature/x');
    expect(finishBranch(' 功能/支付 ')).toBe('功能/支付');
  });
});
