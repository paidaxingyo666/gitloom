import { describe, expect, it } from 'vitest';
import { initials } from './projectIdentity';

describe('initials', () => {
  it.each([
    ['IdeaGit', 'IG'], ['shop-app', 'SA'], ['my cool project', 'MP'], ['demo', 'D'], ['README', 'R'], ['myProject', 'M'], ['商城-后台', '商后'], ['a_b.c', 'AC'], ['--', ''],
  ])('%s → %s', (n, e) => expect(initials(n)).toBe(e));
});
