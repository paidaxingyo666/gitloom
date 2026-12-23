/** 项目头像：缩写规则与颜色分配（对应 IDEA 的 AvatarUtils / RecentProjectIconHelper）。 */
import { getSettings, setUiState } from '@/state/settings';

export const COLOR_COUNT = 9;

export function initials(name: string): string {
  const caps = name.match(/\p{Lu}/gu) ?? [];
  // 驼峰：首字母大写且中间还有大写；全大写的名称按分词处理。
  if (caps.length >= 2 && /\p{Ll}/u.test(name) && !/[\s,\-_.`'"]/.test(name)) return caps.slice(0, 2).join('');
  const words = name.split(/[\s,\-_.`'"]+/).filter(Boolean);
  if (!words.length) return '';
  const first = [...words[0]][0];
  return (words.length === 1 ? first : first + [...words[words.length - 1]][0]).toUpperCase();
}

const COLORS = 'project.colors';
const NEXT = 'project.nextColor';

export const projectColor = (path: string, ui: Record<string, any>): number => (ui[COLORS]?.[path] as number | undefined) ?? 0;

/** 首次见到的项目按顺序分配颜色并持久化，因此前 9 个项目颜色互不相同。 */
export function assignColors(paths: string[]) {
  const { ui } = getSettings();
  const known: Record<string, number> = ui[COLORS] ?? {};
  const fresh = paths.filter((p) => known[p] === undefined);
  if (!fresh.length) return;
  let next = (ui[NEXT] as number | undefined) ?? Math.floor(Math.random() * COLOR_COUNT);
  const colors = { ...known };
  for (const p of fresh) colors[p] = next = (next + 1) % COLOR_COUNT;
  setUiState(COLORS, colors);
  setUiState(NEXT, next);
}
