import { beforeEach, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({ rpc, on: () => () => {}, isTauri: false, toRpcError: (e: any) => ({ code: e.code ?? 'error', message: e.message }) }));
const confirm = vi.hoisted(() => vi.fn());
vi.mock('@/ui', () => ({ confirm }));
vi.mock('@/state/notifications', () => ({ notify: vi.fn(), notifyError: vi.fn() }));
const { closeDocument, openDocument } = await import('./fileDocument');

const file = { root: '/r', path: 'f' };
let disk = '';
let during: (() => void) | null = null;
let fail = false;
beforeEach(() => {
  disk = 'one';
  during = null;
  fail = false;
  confirm.mockReset();
  rpc.mockReset().mockImplementation(async (cmd: string, a: any) => {
    if (cmd === 'content.load') return { exists: true, text: disk, hash: `h:${disk}`, encoding: 'UTF-8', bom: false, eol: 'lf' };
    const cb = during;
    during = null;
    cb?.();
    if (fail) throw new Error('disk full');
    disk = a.text;
    return { hash: `h:${disk}` };
  });
});
const open = async () => {
  const d = openDocument(file);
  await vi.waitFor(() => expect(d.state.disk).not.toBeNull());
  return d;
};

it('关闭标签时，保存期间继续输入的内容也写入磁盘', async () => {
  const d = await open();
  d.edit('two');
  during = () => d.edit('two three');
  expect(await closeDocument(file)).toBe(true);
  expect(disk).toBe('two three');
  expect(confirm).not.toHaveBeenCalled();
});

it('保存失败时询问：取消则留下编辑，确认才放弃', async () => {
  const d = await open();
  d.edit('two');
  fail = true;
  confirm.mockResolvedValueOnce(false);
  expect(await closeDocument(file)).toBe(false);
  expect(openDocument(file)).toBe(d);
  expect(d.state.text).toBe('two');
  confirm.mockResolvedValueOnce('ok');
  expect(await closeDocument(file)).toBe(true);
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(disk).toBe('one');
});
