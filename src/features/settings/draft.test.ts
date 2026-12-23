import { describe, expect, it } from 'vitest';
import type { Settings } from '@/api/contract';
import { diffSettings } from './draft';
import { parsePatterns } from './patterns';

const base = { git: { executable: '', protectedBranches: ['main'], autoFetch: false }, log: { sort: 'off' }, ui: { a: 1, 'commit.showMargin': true } } as unknown as Settings;

describe('settings draft', () => {
  it('只输出改动字段，数组整体替换，ui 只取设置页涉及的键', () => {
    const draft = { git: { ...base.git, protectedBranches: ['main', 'rel'] }, log: base.log, ui: { a: 2, 'commit.showMargin': false } } as unknown as Settings;
    expect(diffSettings(base, draft)).toEqual({ git: { protectedBranches: ['main', 'rel'] }, ui: { 'commit.showMargin': false } });
    expect(diffSettings(base, base)).toEqual({});
  });
  it('受保护分支：分号分隔，指出非法正则', () => {
    expect(parsePatterns(' main ; release/.* ;;')).toEqual({ list: ['main', 'release/.*'], invalid: null });
    expect(parsePatterns('main;(').invalid).toBe('(');
  });
});
