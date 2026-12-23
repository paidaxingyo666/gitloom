/** CodeMirror 装订线与挂件不在 React 树内，需要直接生成图标元素。明暗两版都写入变量，由 CSS 选择，换主题时无需重绘。 */
const files = import.meta.glob('../icons/*.svg', { query: '?raw', eager: true, import: 'default' }) as Record<string, string>;
const raw = new Map(Object.entries(files).map(([p, s]) => [p.slice('../icons/'.length, -'.svg'.length), s]));
const cache = new Map<string, { light: string; dark: string; w: number; h: number } | null>();

const url = (svg: string) => `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;

function load(name: string) {
  let hit = cache.get(name);
  if (hit === undefined) {
    const light = raw.get(name);
    if (!light) hit = null;
    else {
      // 与 Icon.tsx 相同的 Islands Dark 调色替换。
      const dark = (raw.get(`${name}_dark`) ?? light).replace(/#CED0D6/gi, '#C3C5CB');
      const size = /<svg[^>]*\bwidth="([\d.]+)"[^>]*\bheight="([\d.]+)"/.exec(light);
      hit = { light: url(light), dark: url(dark), w: size ? +size[1] : 16, h: size ? +size[2] : 16 };
    }
    cache.set(name, hit);
  }
  return hit;
}

export function iconElement(name: string): HTMLSpanElement {
  const el = document.createElement('span');
  el.className = 'ged-icon';
  el.setAttribute('aria-hidden', 'true');
  const i = load(name);
  if (i) {
    el.style.setProperty('--ged-i-light', i.light);
    el.style.setProperty('--ged-i-dark', i.dark);
    el.style.width = `${i.w}px`;
    el.style.height = `${i.h}px`;
  }
  return el;
}
