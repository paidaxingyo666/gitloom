import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContentPayload } from '@/api/contract';
import type { DiffFile } from '@/services';

const rpc = vi.hoisted(() => vi.fn());
const listeners = vi.hoisted(() => new Map<string, (e: any) => void>());
vi.mock('@/api/client', () => ({
  rpc,
  toRpcError: (e: any) => ({ code: e.code ?? 'error', message: e.message, canceled: !!e.canceled }),
  on: (name: string, cb: (e: any) => void) => (listeners.set(name, cb), () => listeners.delete(name)),
  isTauri: false,
}));
const notified = vi.hoisted(() => vi.fn());
const notes = vi.hoisted(() => new Map<string, any>());
vi.mock('@/state/notifications', () => ({ notifyError: notified, notify: (n: any) => notes.set(n.key, n), removeNotification: (k: string) => notes.delete(k) }));
const confirm = vi.hoisted(() => vi.fn());
vi.mock('@/ui', () => ({ confirm }));
vi.stubGlobal('window', Object.assign(globalThis.window ?? {}, { addEventListener() {}, removeEventListener() {} }));
const { DiffDoc, openDoc, settleDocs } = await import('./doc');

const payload = (text: string): ContentPayload =>
  ({ exists: true, binary: false, tooLarge: false, text, encoding: 'UTF-8', bom: false, eol: 'lf', size: text.length, hash: `h:${text}` }) as ContentPayload;
const file: DiffFile = {
  root: '/r', path: 'a.txt', status: 'modified',
  left: { ref: { kind: 'revision', root: '/r', rev: 'HEAD', path: 'a.txt' }, title: 'HEAD' },
  right: { ref: { kind: 'worktree', root: '/r', path: 'a.txt' }, title: 'Local', editable: true },
};

const stagedFile: DiffFile = { ...file, right: { ref: { kind: 'index', root: '/r', path: 'a.txt' }, title: 'Staged', editable: true } };

let disk = '';
let afterStage: (() => void) | null = null;
let hold: ((v?: unknown) => void)[] | null = null;
beforeEach(() => {
  vi.useFakeTimers();
  disk = 'one';
  hold = null;
  afterStage = null;
  notified.mockClear();
  notes.clear();
  confirm.mockReset();
  rpc.mockReset().mockImplementation(async (cmd: string, a: any) => {
    if (cmd === 'diff.load') {
      const right = disk;
      if (hold) await new Promise((r) => hold!.push(r));
      return { left: payload('base'), right: payload(right) };
    }
    if (cmd === 'content.load') return payload(disk);
    if (cmd === 'content.save') {
      if (a.expectedHash !== `h:${disk}`) throw Object.assign(new Error('changed'), { code: 'fileChanged' });
      disk = a.text;
      return { hash: `h:${a.text}` };
    }
    if (cmd === 'stage.writeIndex') {
      if ('expectedHash' in a && a.expectedHash !== `h:${disk}`) throw Object.assign(new Error('changed'), { code: 'fileChanged' });
      disk = a.text;
      afterStage?.();
      return null;
    }
    throw new Error(cmd);
  });
});
afterEach(async () => {
  // 用例里未关闭的文档不带到下一个。
  confirm.mockReset().mockResolvedValue('ok');
  await settleDocs();
  vi.useRealTimers();
});

const open = async () => {
  const d = new DiffDoc(file);
  await vi.advanceTimersByTimeAsync(0);
  expect(d.state.phase).toBe('ready');
  return d;
};
const changed = () => listeners.get('repo.changed')!({ root: '/r', kinds: ['worktree'] });

describe('DiffDoc', () => {
  it('停顿后写回一次，按块应用时立即写回', async () => {
    const d = await open();
    d.edit('right', 'a');
    d.edit('right', 'ab');
    await vi.advanceTimersByTimeAsync(200);
    expect(disk).toBe('one');
    await vi.advanceTimersByTimeAsync(200);
    expect(disk).toBe('ab');
    expect(rpc.mock.calls.filter(([c]) => c === 'content.save')).toHaveLength(1);
    d.edit('right', 'now', true);
    await vi.advanceTimersByTimeAsync(0);
    expect(disk).toBe('now');
    expect(d.dirty).toBe(false);
  });

  it('没有编辑时直接采用磁盘上的新内容', async () => {
    const d = await open();
    disk = 'two';
    changed();
    await vi.advanceTimersByTimeAsync(200);
    expect(d.state.right!.text).toBe('two');
    expect(d.state.external).toBeUndefined();
  });

  it('编辑期间磁盘被改动：不覆盖，由用户选择', async () => {
    for (const use of ['disk', 'mine'] as const) {
      disk = 'one';
      const d = await open();
      d.edit('right', 'mine');
      disk = 'outside';
      await vi.advanceTimersByTimeAsync(400);
      expect(disk).toBe('outside');
      expect(d.state.external?.payload.text).toBe('outside');
      d.resolveExternal(use);
      await vi.advanceTimersByTimeAsync(400);
      expect(d.state.external).toBeUndefined();
      expect(disk).toBe(use === 'disk' ? 'outside' : 'mine');
      expect(d.state.right!.text).toBe(disk);
      d.dispose();
    }
    expect(notified).not.toHaveBeenCalled();
  });

  it('编辑暂存区期间暂存内容被外部改动：不覆盖，由用户选择', async () => {
    const d = new DiffDoc(stagedFile);
    await vi.advanceTimersByTimeAsync(0);
    d.edit('right', 'mine');
    disk = 'outside';
    await vi.advanceTimersByTimeAsync(400);
    expect(disk).toBe('outside');
    expect(d.state.external?.payload.text).toBe('outside');
    expect(d.externalStaged).toBe(true);
    d.resolveExternal('mine');
    await vi.advanceTimersByTimeAsync(400);
    expect(disk).toBe('mine');
    expect(notified).not.toHaveBeenCalled();
    d.dispose();
  });

  it('写入暂存区后又立刻被外部改动：不认作自己的版本，下次编辑不会盖掉它', async () => {
    const d = new DiffDoc(stagedFile);
    await vi.advanceTimersByTimeAsync(0);
    afterStage = () => {
      disk = 'outside';
      afterStage = null;
      d.edit('right', 'mine too', true);
    };
    d.edit('right', 'mine', true);
    await vi.advanceTimersByTimeAsync(400);
    expect(disk).toBe('outside');
    expect(d.state.external?.payload.text).toBe('outside');
    d.resolveExternal('disk');
    d.dispose();
  });

  it('载入期间发生的编辑不会被旧结果盖掉', async () => {
    const d = await open();
    hold = [];
    changed();
    await vi.advanceTimersByTimeAsync(150);
    d.edit('right', 'typed', true);
    const pending = hold;
    hold = null;
    pending.forEach((r) => r());
    await vi.advanceTimersByTimeAsync(300);
    expect(d.state.right!.text).toBe('typed');
    expect(disk).toBe('typed');
  });

  it('保存失败有提示，内容仍保留', async () => {
    const d = await open();
    rpc.mockImplementationOnce(async () => {
      throw Object.assign(new Error('denied'), { code: 'io' });
    });
    d.edit('right', 'x', true);
    await vi.advanceTimersByTimeAsync(0);
    expect(notified).toHaveBeenCalledTimes(1);
    expect(d.state.right!.text).toBe('x');
    expect(d.dirty).toBe(true);
  });

  it('关闭时写回尚未保存的编辑', async () => {
    const d = await open();
    d.edit('right', 'last');
    d.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(disk).toBe('last');
  });

  const conflicted = async () => {
    const d = openDoc(file, 'tab');
    await vi.advanceTimersByTimeAsync(0);
    d.edit('right', 'mine');
    disk = 'outside';
    return d;
  };

  it('关闭标签前询问：取消则留下，保留编辑则写回，载入磁盘则放弃', async () => {
    const d = await conflicted();
    confirm.mockResolvedValueOnce(false);
    expect(await settleDocs('tab')).toBe(false);
    expect(d.state.right!.text).toBe('mine');
    expect(disk).toBe('outside');
    expect(await settleDocs('other tab')).toBe(true);
    confirm.mockResolvedValueOnce('ok');
    expect(await settleDocs('tab')).toBe(true);
    expect(disk).toBe('mine');
    d.dispose();

    disk = 'one';
    const e = await conflicted();
    confirm.mockResolvedValueOnce('extra');
    expect(await settleDocs('tab')).toBe(true);
    expect(disk).toBe('outside');
    expect(e.state.right!.text).toBe('outside');
    e.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(notes.size).toBe(0);
  });

  it('来不及询问就离开：编辑保留并通知，重新打开后继续，处理后不再保留', async () => {
    const d = await conflicted();
    d.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(disk).toBe('outside');
    expect(notes.size).toBe(1);
    const again = openDoc(file, 'tab');
    expect(again).toBe(d);
    expect(notes.size).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(again.state.right!.text).toBe('mine');
    expect(again.state.external?.payload.text).toBe('outside');
    again.dispose();
    await vi.advanceTimersByTimeAsync(0);
    [...notes.values()][0].actions.find((a: any) => a.text === 'Keep Memory Changes').run();
    await vi.advanceTimersByTimeAsync(0);
    expect(disk).toBe('mine');
    expect(notes.size).toBe(0);
    const fresh = openDoc(file);
    expect(fresh).not.toBe(d);
    fresh.dispose();
  });

  it('离开项目时，保留着的编辑也要询问；保存失败时可放弃', async () => {
    const d = openDoc(file);
    await vi.advanceTimersByTimeAsync(0);
    const normal = rpc.getMockImplementation()!;
    rpc.mockImplementation(async (cmd: string, a: any) => {
      if (cmd === 'content.save') throw Object.assign(new Error('denied'), { code: 'io' });
      return normal(cmd, a);
    });
    d.edit('right', 'x');
    d.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(notes.size).toBe(1);
    confirm.mockResolvedValueOnce(false);
    expect(await settleDocs()).toBe(false);
    confirm.mockResolvedValueOnce('ok');
    expect(await settleDocs()).toBe(true);
    expect(notes.size).toBe(0);
    expect(await settleDocs()).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('磁盘又变回编辑前的内容：冲突消失，编辑写回', async () => {
    const d = await conflicted();
    await vi.advanceTimersByTimeAsync(400);
    expect(d.state.external).toBeTruthy();
    disk = 'one';
    changed();
    await vi.advanceTimersByTimeAsync(200);
    expect(d.state.external).toBeUndefined();
    expect(disk).toBe('mine');
    d.dispose();
  });
});
