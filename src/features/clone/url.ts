/** 克隆地址的解析与校验（纯函数）。 */

/** 目录名取 URL 最后一段并去掉 .git；文件系统不允许的字符替换为 _。 */
export function directoryNameFromUrl(url: string): string {
  const u = url.trim().replace(/[?#].*$/, '').replace(/[\\/]+$/, '').replace(/\.git$/i, '').replace(/[\\/]+$/, '');
  const withoutScheme = u.replace(/^[a-z][a-z\d+.-]*:\/\//i, '');
  // 只有主机名时推不出仓库名。
  if (withoutScheme !== u && !withoutScheme.includes('/')) return '';
  const name = u.slice(Math.max(u.lastIndexOf('/'), u.lastIndexOf('\\'), u.lastIndexOf(':')) + 1);
  return name.replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/^\.+$/, '').replace(/[. ]+$/, '');
}

/** 看上去可以交给 git clone 的地址：scheme://、scp 形式或本地路径。 */
export function looksLikeRepositoryUrl(text: string): boolean {
  const t = text.trim();
  if (!t || /\s/.test(t) || t.startsWith('-')) return false;
  return /^(https?|ssh|git|file|ftps?):\/\/[^/]*\/.+/i.test(t) || /^[\w.-]+@[\w.-]+:.+/.test(t);
}

export function isValidUrl(text: string): boolean {
  const t = text.trim();
  if (!t || t.startsWith('-') || /[\r\n]/.test(t)) return false;
  // git 的 ext:: 传输会执行任意命令，粘贴来的地址不应触发它。
  if (/^[a-z][\w+.-]*::/i.test(t)) return false;
  return looksLikeRepositoryUrl(t) || /^([\\/~.]|[a-z]:[\\/])/i.test(t) || /^[\w.-]+:[^\\].*/.test(t);
}

/** 剪贴板里只有明显是仓库的地址才预填，避免把普通网页链接当成仓库。 */
export const isClipboardRepository = (t: string) => looksLikeRepositoryUrl(t) && (/\.git$/i.test(t.trim()) || !/^(https?|ftps?):/i.test(t.trim()) || /^https?:\/\/(www\.)?(github|gitlab|bitbucket|gitee)\.\w+\/[^/]+\/[^/?#]+\/?$/i.test(t.trim()));

/** 去掉 URL 中的密码后再写入历史。 */
export const withoutPassword = (url: string) => url.replace(/^([a-z][a-z\d+.-]*:\/\/)([^/@:]*)(:[^/@]*)?@/i, (_m, scheme: string, user: string, pw?: string) => (pw === undefined && scheme.toLowerCase().startsWith('ssh') ? `${scheme}${user}@` : scheme));

export function directoryNameError(name: string): 'empty' | 'invalid' | null {
  if (!name.trim()) return 'empty';
  return /[<>:"|?*\u0000-\u001f\\/]/.test(name) || /^\.{1,2}$/.test(name) ? 'invalid' : null;
}
