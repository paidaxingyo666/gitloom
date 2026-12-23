/**
 * 双语文案：调用处同时写英文与中文，例如 `tr('Commit and Push…', '提交并推送…')`。
 * 英文以 IDEA 的 *Bundle.properties 为准；中文用 Git 圈通用译法。
 * 语言切换后整棵界面树按 key 重新挂载，因此直接在 render 中调用即可。
 */
export type Lang = 'zh' | 'en';

let current: Lang = detect();

function detect(): Lang {
  return typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

export function setLanguage(setting: 'system' | Lang) {
  current = setting === 'system' ? detect() : setting;
  if (typeof document !== 'undefined') document.documentElement.lang = current === 'zh' ? 'zh-CN' : 'en';
}

export function lang(): Lang {
  return current;
}

export function tr(en: string, zh: string): string {
  return current === 'zh' ? zh : en;
}

/** 以英文求值，供中文界面按英文名搜索。`fn` 必须同步。 */
export function inEnglish<T>(fn: () => T): T {
  const saved = current;
  current = 'en';
  try {
    return fn();
  } finally {
    current = saved;
  }
}

/** 英文单复数：`plural(n, 'file', 'files')`。中文直接写量词即可。 */
export function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}
