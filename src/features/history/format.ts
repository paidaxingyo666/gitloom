/** 日期与哈希的显示。 */
import type { Hash } from '@/api/contract';
import { lang, tr } from '@/i18n';

const locale = () => (lang() === 'zh' ? 'zh-CN' : undefined);
const cache = new Map<string, Intl.DateTimeFormat>();
function formatter(kind: 'date' | 'time' | 'full'): Intl.DateTimeFormat {
  const key = `${kind}${locale()}`;
  let f = cache.get(key);
  if (!f) {
    const date: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'numeric', day: 'numeric' };
    const time: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' };
    cache.set(key, (f = new Intl.DateTimeFormat(locale(), kind === 'date' ? date : kind === 'time' ? time : { ...date, ...time })));
  }
  return f;
}

/** 距今天的天数，0 为今天，1 为昨天。 */
function daysAgo(t: number, now: number): number {
  const day = (x: number) => {
    const d = new Date(x);
    return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  };
  return Math.round((day(now) - day(t)) / 86_400_000);
}

/** 今天、昨天用文字，其余用本地短日期。 */
export function prettyDate(t: number, now = Date.now()): string {
  const n = daysAgo(t, now);
  return n === 0 ? tr('Today', '今天') : n === 1 ? tr('Yesterday', '昨天') : formatter('date').format(t);
}

export function prettyDateTime(t: number, now = Date.now()): string {
  const n = daysAgo(t, now);
  return n === 0 || n === 1 ? `${prettyDate(t, now)} ${formatter('time').format(t)}` : fullDateTime(t);
}

export const fullDateTime = (t: number) => formatter('full').format(t);

export const shortHash = (h: Hash) => h.slice(0, 8);
export const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
export const parentDir = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
