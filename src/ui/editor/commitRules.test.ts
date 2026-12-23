import { describe, expect, it } from 'vitest';
import { inspectCommitMessage, reformatCommitMessage, wrapLine } from './commitRules';

describe('提交消息检查', () => {
  it('合规消息没有问题', () => {
    expect(inspectCommitMessage('')).toEqual([]);
    expect(inspectCommitMessage(`${'a'.repeat(72)}\n\n${'b'.repeat(72)}\n`)).toEqual([]);
  });
  it('第二行非空', () => {
    expect(inspectCommitMessage('fix\nbody')).toEqual([{ kind: 'blankLine', line: 1, from: 4, to: 8, limit: 0 }]);
    expect(inspectCommitMessage('fix\nbody', { blankLine: false })).toEqual([]);
  });
  it('标出超出部分的偏移', () => {
    const [s, b] = inspectCommitMessage('abcdef\n\n1234567', { subjectLimit: 5, bodyLimit: 4 });
    expect(s).toMatchObject({ kind: 'subjectLimit', from: 5, to: 6, limit: 5 });
    expect(b).toMatchObject({ kind: 'bodyLimit', line: 2, from: 12, to: 15 });
    expect(inspectCommitMessage('abcdef', { subjectLimit: 0 })).toEqual([]);
  });
});

describe('折行', () => {
  it('在空格处断开并保留缩进', () => {
    expect(wrapLine('aaa bbb ccc', 7)).toEqual(['aaa bbb', 'ccc']);
    expect(wrapLine('  aaa bbb ccc', 6)).toEqual(['  aaa', '  bbb', '  ccc']);
  });
  it('没有断点时保持超长', () => {
    expect(wrapLine('https://example.com/very/long', 10)).toEqual(['https://example.com/very/long']);
    expect(wrapLine('see https://example.com/very/long ok', 10)).toEqual(['see', 'https://example.com/very/long', 'ok']);
  });
  it('中文可在任意字间断开，标点不落行首', () => {
    expect(wrapLine('修复滚动，更新文档', 4)).toEqual(['修复滚', '动，更新', '文档']);
  });
  it('重新格式化补空行、折正文、不动主题', () => {
    expect(reformatCommitMessage('subject is long\nbody text here', { subjectLimit: 5, bodyLimit: 9 })).toBe('subject is long\n\nbody text\nhere');
    const done = 'a\n\nb';
    expect(reformatCommitMessage(done)).toBe(done);
  });
});
