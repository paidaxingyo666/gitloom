import { describe, expect, it } from 'vitest';
import { prettySquash, trimAutosquash } from './squashMessage';

describe('prettySquash', () => {
  it('普通消息用三个换行连接并去重', () => {
    expect(prettySquash(['a', 'b\n\nbody', 'a'])).toBe('a\n\n\nb\n\nbody');
  });
  it('目标在选中范围内的 fixup! 只留正文，空正文略去', () => {
    expect(prettySquash(['Add x', 'fixup! Add x', 'squash! Add x\n\nmore'])).toBe('Add x\n\n\nmore');
  });
  it('目标不在范围内时保留完整消息', () => {
    expect(prettySquash(['Add x', 'fixup! Add y'])).toBe('Add x\n\n\nfixup! Add y');
  });
  it('兼容 CRLF', () => {
    expect(trimAutosquash('amend! T\r\n\r\nT2\r\nbody')).toBe('T2\r\nbody');
  });
});
