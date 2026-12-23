import { describe, expect, it, vi } from 'vitest';
import type { Interaction } from '@/api/contract';
import { InteractionQueue } from './queue';

const req = (id: string): Interaction => ({ id, kind: 'secret', payload: { text: id } });
const tick = () => new Promise((r) => setTimeout(r, 0));

function setup() {
  const shown: { id: string; finish: (v?: unknown) => void }[] = [];
  const respond = vi.fn();
  const q = new InteractionQueue({
    respond,
    show: (i) => {
      let finish!: (v?: unknown) => void;
      const result = new Promise<unknown>((r) => (finish = r));
      shown.push({ id: i.id, finish });
      return { result, close: () => finish(undefined) };
    },
  });
  return { q, shown, respond };
}

describe('InteractionQueue', () => {
  it('逐个显示，取消应答 null', async () => {
    const { q, shown, respond } = setup();
    q.push(req('a'));
    q.push(req('b'));
    q.push(req('a'));
    expect(shown.map((s) => s.id)).toEqual(['a']);
    shown[0].finish({ value: 'x' });
    await tick();
    expect(respond).toHaveBeenLastCalledWith('a', { value: 'x' });
    expect(shown.map((s) => s.id)).toEqual(['a', 'b']);
    shown[1].finish(undefined);
    await tick();
    expect(respond).toHaveBeenLastCalledWith('b', null);
    expect(shown).toHaveLength(2);
  });
  it('已结束的请求再次出现时不显示', async () => {
    const { q, shown } = setup();
    q.closed('a');
    q.push(req('a'));
    q.push(req('b'));
    shown[0].finish({ value: 'x' });
    q.push(req('b'));
    await tick();
    q.push(req('b'));
    expect(shown.map((s) => s.id)).toEqual(['b']);
  });
  it('后端撤销后关闭对话框且不再应答', async () => {
    const { q, shown, respond } = setup();
    q.push(req('a'));
    q.push(req('b'));
    q.push(req('c'));
    q.closed('b');
    q.closed('a');
    await tick();
    expect(respond).not.toHaveBeenCalled();
    expect(shown.map((s) => s.id)).toEqual(['a', 'c']);
    expect(q.pending()).toEqual(['c']);
  });
});
