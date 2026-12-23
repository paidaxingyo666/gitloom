/** 提交图颜色：颜色编号 → RGB（DefaultColorGenerator）。亮暗主题同一色相，只有明度不同。 */
const cache = new Map<number, [dark: string, light: string]>();

function hueOf(r: number, g: number, b: number): number {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === min) return 0;
  const d = max - min;
  const rc = (max - r) / d;
  const gc = (max - g) / d;
  const bc = (max - b) / d;
  const h = (r === max ? bc - gc : g === max ? 2 + rc - bc : 4 + gc - rc) / 6;
  return Math.fround(h < 0 ? h + 1 : h);
}

function hsb(hue: number, s: number, v: number): string {
  const h = Math.fround((hue - Math.floor(hue)) * 6);
  const f = Math.fround(h - Math.floor(h));
  const F = Math.fround;
  const p = F(v * F(1 - s));
  const q = F(v * F(1 - F(s * f)));
  const t = F(v * F(1 - F(s * F(1 - f))));
  const rgb = [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][Math.floor(h) % 6];
  return `#${rgb.map((c) => Math.floor(F(F(c * 255) + 0.5)).toString(16).padStart(2, '0')).join('')}`;
}

export function graphColor(id: number, dark: boolean): string {
  if (id === 0) return 'var(--fg)';
  let c = cache.get(id);
  if (!c) {
    const range = (a: number, b: number) => Math.abs(((Math.imul(id, a) + b) | 0) % 100) + 70;
    const hue = hueOf(range(200, 30), range(130, 50), range(90, 100));
    const s = Math.fround(0.6);
    c = [hsb(hue, s, Math.fround(0.6)), hsb(hue, s, Math.fround(0.7))];
    cache.set(id, c);
  }
  return c[dark ? 0 : 1];
}
