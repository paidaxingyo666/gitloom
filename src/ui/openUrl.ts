import { isTauri } from '@/api/client';

/** 在系统浏览器打开网址；只允许 http(s) 与 mailto，避免仓库内容里的任意协议被执行。 */
export async function openExternal(url: string): Promise<void> {
  if (!/^(https?:|mailto:)/i.test(url)) return;
  if (isTauri) {
    const { openUrl } = await import('@tauri-apps/plugin-opener');
    await openUrl(url);
  } else {
    window.open(url, '_blank', 'noopener');
  }
}
