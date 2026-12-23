/** 绝对路径的显示与拆分（纯函数）。两种分隔符都认，因为 Windows 上两者皆合法。 */
import { isWindows } from '@/platform';

let home = '';

export function setHome(dir: string) {
  home = trimEnd(dir);
}
export const homeDir = () => home;

const trimEnd = (p: string) => (p.length > 1 && !/^[a-z]:[\\/]?$/i.test(p) ? p.replace(/[\\/]+$/, '') : p);
const same = (a: string, b: string, win: boolean) => (win ? a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase() : a === b);

/** 去掉末尾分隔符并按平台比较。 */
export const samePath = (a: string, b: string, win = isWindows) => same(trimEnd(a), trimEnd(b), win);

/** 用于界面显示：家目录缩写为 ~，Windows 用反斜杠。 */
export function displayPath(p: string, homePath = home, win = isWindows): string {
  let s = p;
  if (homePath && s.length >= homePath.length && same(s.slice(0, homePath.length), homePath, win) && (s.length === homePath.length || /[\\/]/.test(s[homePath.length]))) s = `~${s.slice(homePath.length)}`;
  return win ? s.replace(/\//g, '\\') : s;
}

/** 支持用户输入 ~ 开头的路径。 */
export function expandHome(p: string, homePath = home): string {
  const t = p.trim();
  return homePath && /^~(?=$|[\\/])/.test(t) ? homePath + t.slice(1) : t;
}

export function splitPath(p: string, win = isWindows): { parent: string; name: string } {
  const s = trimEnd(p.trim());
  const i = win ? Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\')) : s.lastIndexOf('/');
  if (i < 0) return { parent: '', name: s };
  const parent = s.slice(0, i);
  // 根目录与盘符根要保留分隔符，否则含义会变。
  return { parent: parent === '' ? s[i] : /^[a-z]:$/i.test(parent) ? parent + s[i] : parent, name: s.slice(i + 1) };
}

export function joinPath(dir: string, name: string, win = isWindows): string {
  if (!dir) return name;
  return /[\\/]$/.test(dir) ? dir + name : dir + (win ? '\\' : '/') + name;
}

export const isAbsolute = (p: string, win = isWindows) => (win ? /^([a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(p) : p.startsWith('/'));
export const baseName = (p: string) => splitPath(p, true).name || p;
