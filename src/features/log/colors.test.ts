import { describe, expect, it } from 'vitest';
import { graphColor } from './colors';

const javaHash = (s: string) => {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
  return h;
};

describe('graphColor', () => {
  // [编号, 亮, 暗]
  const table: [number, string, string][] = [
    [1, '#47A1B3', '#3D8A99'], [2, '#6647B3', '#573D99'], [3, '#4762B3', '#3D5499'], [4, '#47B398', '#3D9982'], [5, '#8847B3', '#743D99'],
    [6, '#4747B3', '#3D3D99'], [7, '#47B347', '#3D993D'], [8, '#57B347', '#4A993D'], [9, '#B37D47', '#996B3D'], [10, '#88B347', '#74993D'],
    [javaHash('master'), '#77B347', '#66993D'], [javaHash('main'), '#47A1B3', '#3D8A99'], [javaHash('origin/master'), '#B38C47', '#99783D'],
    [javaHash('origin/main'), '#5A47B3', '#4D3D99'], [javaHash('HEAD'), '#47B398', '#3D9982'],
  ];
  it.each(table)('id %i', (id, light, dark) => {
    expect(graphColor(id, false).toUpperCase()).toBe(light);
    expect(graphColor(id, true).toUpperCase()).toBe(dark);
  });
  it('0 为前景色', () => expect(graphColor(0, true)).toBe('var(--fg)'));
});
