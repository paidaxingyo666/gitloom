import { describe, expect, it } from 'vitest';
import type { ConsoleLine } from '@/api/contract';
import { appendLines, configRange, progressKey, stripAnsi, truncate } from './format';

const line = (seq: number, text: string, kind: ConsoleLine['kind'] = 'stderr', root = '/r'): ConsoleLine => ({ seq, text, kind, root, time: 0 });
const name = () => 'r';

describe('console format', () => {
  it('清理转义序列', () => {
    expect(stripAnsi('\u001b[1;31mred\u001b[m \u001b[Kx')).toBe('red x');
    expect(stripAnsi('\u001b]0;title\u0007a')).toBe('a');
  });
  it('超长文本保留头尾', () => {
    const s = truncate('a'.repeat(9000) + 'b'.repeat(9000));
    expect(s).toHaveLength(10005);
    expect(s.startsWith('aaa') && s.endsWith('bbb')).toBe(true);
  });
  it('折叠连续的 -c', () => {
    const t = 'git -c core.quotepath=false -c log.showSignature=false fetch origin -c';
    const [a, b] = configRange(t)!;
    expect(t.slice(a, b)).toBe('-c core.quotepath=false -c log.showSignature=false');
    expect(configRange('git fetch')).toBeNull();
  });
  it('识别进度行', () => {
    expect(progressKey('remote: Counting objects:  50% (1/2)')).toBe('Counting objects');
    expect(progressKey('error: 50% failed')).toBeNull();
  });
  it('进度行只留最后一次，重复行忽略，超限时裁剪', () => {
    let r = appendLines([], [line(1, 'Receiving objects:  1% (1/100)'), line(2, 'Receiving objects: 90% (90/100)'), line(3, 'done')], name, 100);
    expect(r.list.map((e) => e.text)).toEqual(['Receiving objects: 90% (90/100)', 'done']);
    r = appendLines(r.list, [line(3, 'done'), line(4, 'x')], name, 100);
    expect(r.list).toHaveLength(3);
    expect(r.from).toBe(2);
    r = appendLines([], Array.from({ length: 21 }, (_, i) => line(i + 1, `l${i}`)), name, 20);
    expect(r.list).toHaveLength(18);
    expect(r.from).toBe(0);
  });
});
