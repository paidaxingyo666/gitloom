/**
 * 目录与文件选择。桌面端用系统对话框；浏览器开发模式没有本地路径，退化为输入路径。
 * 取消一律返回 undefined。
 */
import { isTauri } from '@/api/client';
import { tr } from '@/i18n';
import { prompt } from '@/ui';
import { expandHome, isAbsolute } from './paths';

export interface FileFilter {
  name: string;
  extensions: string[];
}

export interface PickOptions {
  title: string;
  defaultPath?: string;
  /** 浏览器模式下输入框上方的说明。 */
  message?: string;
}

const dialog = () => import('@tauri-apps/plugin-dialog');

async function ask(o: PickOptions): Promise<string | undefined> {
  const v = await prompt({
    title: o.title,
    message: o.message ?? tr('Absolute path:', '绝对路径：'),
    value: o.defaultPath ?? '',
    width: 520,
    validate: (s) => (isAbsolute(expandHome(s)) ? null : tr('Enter an absolute path', '请输入绝对路径')),
  });
  return v && expandHome(v);
}

export async function pickDirectory(o: PickOptions): Promise<string | undefined> {
  if (!isTauri) return ask(o);
  const r = await (await dialog()).open({ directory: true, title: o.title, defaultPath: o.defaultPath || undefined, canCreateDirectories: true });
  return r ?? undefined;
}

export async function pickFile(o: PickOptions & { filters?: FileFilter[] }): Promise<string | undefined> {
  if (!isTauri) return ask(o);
  const r = await (await dialog()).open({ title: o.title, defaultPath: o.defaultPath || undefined, filters: o.filters });
  return r ?? undefined;
}

export async function pickFiles(o: PickOptions & { filters?: FileFilter[] }): Promise<string[]> {
  if (!isTauri) {
    const one = await ask(o);
    return one ? [one] : [];
  }
  return (await (await dialog()).open({ multiple: true, title: o.title, defaultPath: o.defaultPath || undefined, filters: o.filters })) ?? [];
}

/** 选择保存位置；只返回路径，写入由后端完成。覆盖确认由系统对话框负责。 */
export async function saveFile(o: PickOptions & { filters?: FileFilter[] }): Promise<string | undefined> {
  if (!isTauri) return ask(o);
  const r = await (await dialog()).save({ title: o.title, defaultPath: o.defaultPath || undefined, filters: o.filters });
  return r ?? undefined;
}
