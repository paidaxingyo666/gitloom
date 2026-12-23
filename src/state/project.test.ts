import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({ rpc, on: () => () => {} }));
const { closeProject, coalesced, openProject, reloadRepos, useProject } = await import('./project');

const info = (id: string) => ({ id, path: `/${id}`, name: id, roots: [`/${id}`], dubiousRoots: [] });

beforeEach(() => {
  useProject.setState({ project: null, repos: [], activeRoot: null, ready: false });
  rpc.mockReset();
});

describe('reloadRepos', () => {
  it('旧项目迟到的失败不影响正在打开的新项目', async () => {
    let failOld!: (e: Error) => void;
    rpc.mockImplementation(async (cmd: string, a: any) => {
      if (cmd === 'project.open') return info(a.path);
      if (cmd === 'repo.list') return a.project === 'A' ? new Promise((_, rej) => (failOld = rej)) : [{ root: `/${a.project}` }];
    });
    useProject.setState({ project: info('A') as any });
    const old = reloadRepos();
    await vi.waitFor(() => expect(failOld).toBeTruthy());
    await closeProject();
    const opened = openProject('B');
    await vi.waitFor(() => expect(useProject.getState().project?.id).toBe('B'));
    failOld(new Error('Unknown project: A'));
    await expect(opened).resolves.toMatchObject({ id: 'B' });
    await old;
    expect(useProject.getState()).toMatchObject({ ready: true, repos: [{ root: '/B' }] });
  });
});

describe('coalesced', () => {
  it('没有项目时立即结束，之后仍可再次读取', async () => {
    const read = vi.fn(async () => {});
    const reload = coalesced(read);
    await reload();
    expect(read).not.toHaveBeenCalled();
    useProject.setState({ project: info('A') as any });
    await reload();
    expect(read).toHaveBeenCalledTimes(1);
  });
  it('并发调用合并为至多再读一次；当前项目自身的失败要抛出', async () => {
    useProject.setState({ project: info('A') as any });
    const read = vi.fn(async () => {});
    const reload = coalesced(read);
    const first = reload();
    await Promise.resolve();
    await Promise.all([first, reload(), reload()]);
    expect(read).toHaveBeenCalledTimes(2);
    read.mockRejectedValueOnce(new Error('bad'));
    await expect(reload()).rejects.toThrow('bad');
  });
});
