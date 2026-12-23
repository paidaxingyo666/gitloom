import { describe, expect, it } from 'vitest';
import { displayPath, expandHome, isAbsolute, joinPath, samePath, splitPath } from './paths';

describe('paths', () => {
  it('缩写家目录，且不误伤同前缀目录', () => {
    expect(displayPath('/Users/a/x', '/Users/a', false)).toBe('~/x');
    expect(displayPath('/Users/a', '/Users/a', false)).toBe('~');
    expect(displayPath('/Users/abc/x', '/Users/a', false)).toBe('/Users/abc/x');
    expect(displayPath('c:/Users/A/x', 'C:\\Users\\a', true)).toBe('~\\x');
  });
  it('展开 ~', () => {
    expect(expandHome(' ~/x ', '/h')).toBe('/h/x');
    expect(expandHome('~x', '/h')).toBe('~x');
  });
  it('拆分保留根与盘符', () => {
    expect(splitPath('/a/b/', false)).toEqual({ parent: '/a', name: 'b' });
    expect(splitPath('/a', false)).toEqual({ parent: '/', name: 'a' });
    expect(splitPath('C:\\a', true)).toEqual({ parent: 'C:\\', name: 'a' });
    expect(splitPath('C:/x\\y z', true)).toEqual({ parent: 'C:/x', name: 'y z' });
    // macOS 文件名允许反斜杠。
    expect(splitPath('/a/b\\c', false)).toEqual({ parent: '/a', name: 'b\\c' });
  });
  it('拼接与绝对路径判断', () => {
    expect(joinPath('C:\\', 'a', true)).toBe('C:\\a');
    expect(joinPath('/a', 'b', false)).toBe('/a/b');
    expect(isAbsolute('C:/a', true)).toBe(true);
    expect(isAbsolute('\\\\srv\\share', true)).toBe(true);
    expect(isAbsolute('/a', true)).toBe(false);
    expect(isAbsolute('a', false)).toBe(false);
  });
  it('Windows 路径比较不区分大小写与分隔符', () => {
    expect(samePath('C:/A/', 'c:\\a', true)).toBe(true);
    expect(samePath('/A', '/a', false)).toBe(false);
  });
});
