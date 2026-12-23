import { expect, it } from 'vitest';
import { setLanguage } from '@/i18n';
import { errorMessage, rootErrorMessage } from './errorMessage';

it('自动保存被占用位置挡住时用界面语言说明，并列出文件', () => {
  setLanguage('zh');
  for (const reason of ['pathOccupied', 'saveFailed']) {
    const text = rootErrorMessage({ reason, message: 'Files are in the way', files: ['dir/a.txt', 'b.txt'] });
    expect(text).toContain('无法保存本地更改');
    expect(text).toContain('\ndir/a.txt\nb.txt');
    expect(text).not.toContain('Files are in the way');
  }
  const many = errorMessage({ code: 'pathOccupied', message: '', details: { files: Array.from({ length: 12 }, (_, i) => `f${i}`) } });
  expect(many).toContain('f9\n以及另外 2 个');
  expect(many).not.toContain('f10');
});

it('其他错误保留原文；有损文本单独说明', () => {
  setLanguage('zh');
  expect(errorMessage({ code: 'saveFailed', message: 'disk full\n' })).toBe('disk full');
  expect(errorMessage({ code: 'lossyText', message: 'x' })).toContain('没有写入');
});

it('保存失败又没能放回：换成说明后仍指出内容留在哪份搁置里', () => {
  setLanguage('zh');
  const tail = '\nLocal changes were not fully restored and are kept in the shelf: A, B';
  const text = rootErrorMessage({ reason: 'saveFailed', message: `io${tail}`, files: ['x'] });
  expect(text).toContain('\nx');
  expect(text).toContain('仍保存在搁置中：A, B');
  expect(errorMessage({ code: 'io', message: `io${tail}` })).toBe('io\n本地更改没有完全恢复，仍保存在搁置中：A, B');
});
