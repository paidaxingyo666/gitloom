// 差异查看器用例的公共部分：环境、每个用例的初始状态与界面操作。
// 环境变量：GITLOOM_VITE 复用已运行的 vite；GITLOOM_NO_BUILD 跳过后端构建；GITLOOM_SHOTS 指定截图目录；
// GITLOOM_ENGINE=webkit 改用 WebKit（macOS 桌面版的内核）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { after, before } from 'node:test';
import { chromium, webkit } from '@playwright/test';
import { browserExecutable, startEnv } from './env.mjs';

export const mac = process.platform === 'darwin';
export const mod = mac ? 'Meta' : 'Control';
export const SHOTS = process.env.GITLOOM_SHOTS;
export const F = 'src/order.ts';
export const engine = process.env.GITLOOM_ENGINE === 'webkit' ? 'webkit' : 'chromium';
export let env, repo;
let browser, base;

function webkitExecutable() {
  const cache = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  const dir = fs.existsSync(cache) && fs.readdirSync(cache).filter((d) => d.startsWith('webkit-')).sort().pop();
  return dir ? path.join(cache, dir, 'pw_run.sh') : undefined;
}

before(async () => {
  env = await startEnv({ dir: process.env.GITLOOM_E2E_DIR, noBuild: !!process.env.GITLOOM_NO_BUILD });
  browser = engine === 'webkit' ? await webkit.launch({ executablePath: webkitExecutable() }) : await chromium.launch({ executablePath: browserExecutable() });
  repo = path.join(env.demo, 'shop-app');
  git('config', 'core.autocrlf', 'false');
  // 目录可能留自上一次运行：沿用当时的起点，不把上次的提交带进来。
  base = git('for-each-ref', '--format=%(objectname)', 'refs/e2e/base');
  if (base) return;
  git('add', '-A');
  git('commit', '--allow-empty', '-qm', 'base');
  base = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/e2e/base', base);
});
after(async () => {
  await browser?.close();
  env?.stop();
  if (env && !process.env.GITLOOM_E2E_DIR) fs.rmSync(env.dir, { recursive: true, force: true });
});

export const abs = (p) => path.join(repo, p);
export const read = (p = F) => fs.readFileSync(abs(p), 'utf8');
export const write = (p, s) => (fs.mkdirSync(path.dirname(abs(p)), { recursive: true }), fs.writeFileSync(abs(p), s));
export const git = (...a) => env.git('shop-app', ...a);
export const show = (spec) => env.git('shop-app', 'show', spec);
export const lines = (n, f = (i) => `line ${i}`) => `${Array.from({ length: n }, (_, i) => f(i + 1)).join('\n')}\n`;

/** 等待的上限只用来发现卡死：开发模式逐个模块载入，机器繁忙时单步就可能超过几秒。 */
const LIMIT = 30000;
export const until = async (fn, msg, ms = LIMIT) => {
  for (const end = Date.now() + ms; ; ) {
    let r, why = '';
    try {
      r = await fn();
    } catch (e) {
      why = ` (${e.message})`;
    }
    if (r) return r;
    if (Date.now() > end) assert.fail(`timeout: ${msg}${why}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

/** 每个用例从同一提交、干净的工作区与缺省设置开始。 */
export async function withPage(setup, fn, { lang = 'en', theme = 'dark', settings = {}, ui = {}, width = 1500, height = 900, query = '' } = {}) {
  try {
    if (fs.existsSync(abs('.git/MERGE_HEAD'))) git('merge', '--abort');
  } catch {
    // 冲突状态由下面的 reset 清除。
  }
  // 上一条用例的提交在后台同步暂存区，锁可能还没放开。
  await until(() => !fs.existsSync(abs('.git/index.lock')) && (git('reset', '-q', '--hard', base), true), 'reset');
  git('clean', '-fdq');
  await setup();
  // 数据目录可能与其他套件共用，界面语言与主题不能依赖它留下的值。
  await env.rpc('app.patchSettings', { patch: { appearance: { language: lang, theme } } });
  const ctx = await browser.newContext({ viewport: { width, height }, locale: lang === 'en' ? 'en-US' : 'zh-CN', colorScheme: theme, ...(engine === 'chromium' ? { permissions: ['clipboard-read', 'clipboard-write'] } : null) });
  const page = await ctx.newPage();
  page.setDefaultTimeout(LIMIT);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.stack ?? e)));
  try {
    await page.goto(`${env.url}${query}`, { timeout: LIMIT });
    await page.locator('[data-tool-window="commit"]').waitFor();
    await until(() => page.evaluate(async () => !!(await import('/src/state/changes.ts')).useChanges.getState().snapshot), 'project loaded');
    await page.evaluate(
      async ([settings, ui]) => {
        const s = await import('/src/state/settings.ts');
        await s.patchSettings({
          diff: { viewer: 'side', ignorePolicy: 'default', highlightPolicy: 'words', collapseUnchanged: true, contextLines: 4, alignChanges: false, goToNextFile: true, showLineNumbers: true, showWhitespaces: false, softWraps: false },
          ...settings, git: { stagingAreaEnabled: false, ...settings.git },
        });
        for (const k of Object.keys(s.getSettings().ui)) if (k.startsWith('diff.')) s.setUiState(k, undefined);
        for (const [k, v] of Object.entries(ui)) s.setUiState(k, v);
        (await import('/src/state/layout.ts')).setToolWindowVisible('git', false);
        const { reloadChanges, useChanges } = await import('/src/state/changes.ts');
        const { rpc } = await import('/src/api/client.ts');
        const project = (await import('/src/state/project.ts')).useProject.getState().project.id;
        for (const l of useChanges.getState().snapshot.changelists) if (!l.active && l.name === 'Later') await rpc('changes.deleteList', { project, id: l.id });
        await reloadChanges(true);
      },
      [settings, ui],
    );
    await fn(page);
    assert.deepEqual(errors, []);
  } catch (e) {
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `failed-${Date.now() % 100000}.png`) });
    throw e;
  } finally {
    await ctx.close();
  }
}

/** 打开本地改动的差异；files 省略则为全部改动。 */
export async function openLocal(page, file, { req = {} } = {}) {
  await page.evaluate(
    async ([file, req]) => {
      const { services } = await import('/src/services.ts');
      const { localDiffFile } = await import('/src/features/diff/request.ts');
      const snap = (await import('/src/state/changes.ts')).useChanges.getState().snapshot;
      const files = snap.changelists.flatMap((l) => l.changes.map((c) => localDiffFile(c, l.id)));
      services.openDiff({ key: 'test', title: 'Changes', files, index: Math.max(0, files.findIndex((f) => f.path === file)), ...req });
    },
    [file, req],
  );
  await page.locator('.diff-panel').waitFor();
}
/** 由两段文本或任意内容引用打开。 */
export const openRaw = (page, req) => page.evaluate(async (r) => (await import('/src/services.ts')).services.openDiff({ key: 'raw', title: 'raw', index: 0, ...r }), req);
export const text = (t, extra) => ({ ref: { kind: 'text', text: t }, title: 'T', ...extra });

export const editor = (page, side) => page.locator(`.diff-side-body .ged`).nth(side === 'left' ? 0 : 1);
export const status = (page) => page.locator('.diff-status');
export const settled = (page, s) => status(page).filter({ hasText: s }).waitFor();
/** 指定文字所在行的装订线图标。 */
export const gutter = async (page, side, line, cls) => {
  const box = await editor(page, side).locator('.cm-line', { hasText: line }).first().boundingBox();
  const cells = editor(page, side).locator(`.${cls} .cm-gutterElement`);
  for (let i = 0, n = await cells.count(); i < n; i++) {
    const b = await cells.nth(i).boundingBox();
    if (b && b.height && Math.abs(b.y - box.y) < 3) return cells.nth(i);
  }
  return null;
};
export const clickGutter = async (page, side, line, cls) => (await until(() => gutter(page, side, line, cls), `gutter ${cls} at ${line}`)).locator('.ged-icon').click();
export const caret = (page) => page.evaluate(async () => (await import('/src/features/diff/controller.ts')).activeDiff()?.api?.caret());
export const title = (page) => page.locator('.editors [role=tab][aria-selected=true]').innerText();
export const pick = async (page, label, option) => {
  await page.getByLabel(label, { exact: true }).click();
  await page.getByRole('option', { name: option, exact: true }).click();
};
export const shot = (page, name) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, `${name}.png`) }) : null);

export const three = () => {
  const s = lines(40).split('\n');
  s[4] = 'line five';
  s.splice(20, 0, 'inserted A', 'inserted B');
  s.splice(35, 1);
  return s.join('\n');
};
export const threeChanges = () => {
  write('a.txt', lines(40));
  git('add', '-A');
  git('commit', '-qm', 'a');
  write('a.txt', three());
};

/** 填写提交窗口的消息；草稿会跨用例保留，先清空。消息载入之前编辑器只读。 */
export async function writeMessage(page, message) {
  await until(() => page.evaluate(async () => (await import('/src/features/commit/message.ts')).useMessage.getState().ready), 'message loaded');
  await page.locator('[data-tool-window="commit"] .cmt-panel').locator('.cm-content, textarea').first().click();
  await page.keyboard.press(`${mod}+a`);
  await page.keyboard.type(message);
}

export async function commitAs(page, message) {
  await writeMessage(page, message);
  await page.locator('[data-tool-window="commit"]').getByRole('button', { name: 'Commit', exact: true }).click();
}
