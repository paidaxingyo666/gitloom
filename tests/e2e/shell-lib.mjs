// 外壳功能各用例文件共用。环境变量同 sync-lib.mjs。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as common from './sync-lib.mjs';

export const { until, dialog, button, shot, setup, teardown, mod } = common;
export const env = () => common.env;

const RESET = {
  appearance: { theme: 'light', language: 'en', compactMode: false, uiFontSize: 13 },
  git: { executable: '', autoFetch: false },
  commit: { signOff: false },
};

/** 打开页面。project 省略时进入欢迎页；keep 保留上一个用例的设置。 */
export async function open(fn, { project = null, lang = 'en', theme = 'light', platform, viewport = { width: 1280, height: 800 }, settings = {}, keep = false } = {}) {
  const e = common.env;
  if (!keep) {
    const { ui } = await e.rpc('app.settings');
    await e.rpc('app.patchSettings', { patch: { ...RESET, ui: Object.fromEntries(Object.keys(ui).map((k) => [k, null])) } });
  }
  await e.rpc('app.patchSettings', { patch: { appearance: { language: lang, theme } } });
  await e.rpc('app.patchSettings', { patch: settings });
  const ctx = await common.browser.newContext({ viewport, colorScheme: theme === 'dark' ? 'dark' : 'light' });
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (x) => errors.push(String(x.stack ?? x)));
  const url = new URL(e.url);
  url.searchParams.delete('project');
  if (project) url.searchParams.set('project', project);
  else url.searchParams.set('welcome', '1');
  if (platform) url.searchParams.set('platform', platform);
  try {
    await page.goto(url.href);
    await page.locator(project ? '[data-tool-window="commit"]' : '.welcome').waitFor({ timeout: 20000 });
    if (project) await until(() => ready(page), 'project ready', 20000);
    await fn(page, ctx);
    assert.deepEqual(errors, []);
  } catch (x) {
    if (common.SHOTS) await page.screenshot({ path: path.join(common.SHOTS, 'failed.png') });
    throw x;
  } finally {
    await ctx.close();
  }
}

export const ready = (page) => page.evaluate(async () => (await import('/src/state/project.ts')).useProject.getState().ready);
/** 运行动作，等同于从菜单选择。 */
export const action = (page, id) => page.evaluate(async (x) => void (await import('/src/actions/registry.ts')).runAction(x), id);
/** 前端当前的设置。 */
export const settings = (page) => page.evaluate(async () => (await import('/src/state/settings.ts')).getSettings());
/** 在“绝对路径”输入框中填写并确定（浏览器模式的目录选择）。 */
export async function pick(page, p) {
  const input = dialog(page).locator('input');
  await input.fill(p);
  await input.press('Enter');
}
export const shop = () => path.join(common.env.demo, 'shop-app');
/** 工作目录下的临时目录，名称含空格、引号与中文。 */
export const temp = (name) => {
  const d = path.join(common.env.dir, 'tmp', name);
  fs.rmSync(d, { recursive: true, force: true });
  fs.mkdirSync(d, { recursive: true });
  return fs.realpathSync(d);
};
