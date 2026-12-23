/** 作者、日期、哈希等文字的显示规则（VcsUserUtil、DateFormatUtil、CommitPresentationUtil）。 */
import type { CommitDetails, Person } from '@/api/contract';
import { lang, tr } from '@/i18n';

export const SHORT_HASH = 8;
export const shortHash = (h: string) => h.slice(0, SHORT_HASH);

/** 没有名字时取邮箱 @ 之前的部分。 */
export function userName(p: Person): string {
  if (p.name) return p.name;
  const at = p.email.indexOf('@');
  return at > 0 ? p.email.slice(0, at) : p.email;
}

const NAME = /^(\w+)[!-/:-@[-`{-~\s](\w+)$/;
const ASCII = /^[ -~]*$/;

/** 用于判断是否同一人：`John.Smith` 与 `john smith` 相同。 */
export function standardName(p: Person): string {
  const n = userName(p);
  const m = NAME.exec(n);
  if (m) return `${m[1].toLowerCase()} ${m[2].toLowerCase()}`;
  return ASCII.test(n) ? n.toLowerCase() : n;
}
export const samePerson = (a: Person, b: Person) => standardName(a) === standardName(b);

/** 作者与提交者不同时加 `*`；GitHub 网页合并的提交者不算。 */
export function authorText(c: { author: Person; committer: Person }): string {
  return userName(c.author) + (samePerson(c.author, c.committer) || c.committer.email === 'noreply@github.com' ? '' : '*');
}

const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
/** 用户过滤列表里的名字：`john.smith` 显示为 `John Smith`。 */
export function userFilterName(p: Person): string {
  const n = userName(p);
  const m = NAME.exec(n);
  return m ? `${cap(m[1])} ${cap(m[2])}` : n;
}

const formats = new Map<string, { date: Intl.DateTimeFormat; time: Intl.DateTimeFormat }>();
function intl() {
  // 界面语言与系统语言同类时用系统区域设置，保留用户的日期次序与 12/24 小时制。
  const nav = typeof navigator === 'undefined' ? 'en' : navigator.language;
  const l = nav.toLowerCase().startsWith(lang()) ? nav : lang() === 'zh' ? 'zh-CN' : 'en-US';
  let f = formats.get(l);
  if (!f)
    formats.set(
      l,
      (f = {
        date: new Intl.DateTimeFormat(l, { dateStyle: 'short' }),
        time: new Intl.DateTimeFormat(l, { timeStyle: 'short' }),
      }),
    );
  return f;
}
export const formatDate = (ms: number) => intl().date.format(ms);
export const formatTime = (ms: number) => intl().time.format(ms);

const MINUTE = 60_000;
/** 一小时内为相对时间，当天与昨天只显示时刻，更早显示完整日期。 */
export function prettyDateTime(ms: number, now = Date.now()): string {
  const delta = now - ms;
  if (delta >= 0 && delta <= 61 * MINUTE) {
    const n = Math.round(delta / MINUTE);
    if (n === 0) return tr('Moments ago', '刚刚');
    return n === 1 ? tr('A minute ago', '1 分钟前') : tr(`${n} minutes ago`, `${n} 分钟前`);
  }
  const day = (t: number) => new Date(t).setHours(0, 0, 0, 0);
  const today = day(now);
  if (day(ms) === today) return tr(`Today ${formatTime(ms)}`, `今天 ${formatTime(ms)}`);
  if (day(ms) === day(today - 1)) return tr(`Yesterday ${formatTime(ms)}`, `昨天 ${formatTime(ms)}`);
  return `${formatDate(ms)}${lang() === 'zh' ? ' ' : ', '}${formatTime(ms)}`;
}

/** 超长时保留末尾 suffix 个字符，其余以 … 省略。 */
export function shorten(s: string, max: number, suffix = 0, symbol = '…'): string {
  if (s.length <= max) return s;
  return s.slice(0, max - suffix - symbol.length) + symbol + (suffix ? s.slice(-suffix) : '');
}

export type Signature = NonNullable<CommitDetails['signature']>;

/** 签名状态的图标与说明；没有签名时图标为空。 */
export function signatureView(s: Signature): { icon: string | null; text: string } {
  const unverified = (en: string, zh: string) => ({ icon: 'signed', text: tr(`Unverified GPG signature: ${en}`, `未验证的 GPG 签名：${zh}`) });
  switch (s.status) {
    case 'good': return { icon: 'verified', text: tr('Verified GPG signature', '已验证的 GPG 签名') };
    case 'bad': return { icon: 'statusError', text: tr('Bad GPG signature', 'GPG 签名无效') };
    case 'unknown': return unverified('unknown validity', '有效性未知');
    case 'expired': return unverified('expired signature', '签名已过期');
    case 'expiredKey': return unverified('made with expired key', '密钥已过期');
    case 'revoked': return unverified('made with revoked key', '密钥已吊销');
    case 'cannotCheck': return unverified('cannot verify (e.g. missing key)', '无法验证（例如缺少公钥）');
    case 'none': return { icon: null, text: tr('No GPG signature', '没有 GPG 签名') };
  }
}
