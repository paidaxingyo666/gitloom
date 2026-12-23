// 日志补充用例的共用环境：每个用例一份仓库副本与一个新的浏览器上下文。环境变量同 log.test.mjs。
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach } from 'node:test';
import { chromium } from '@playwright/test';
import { browserExecutable, startEnv } from './env.mjs';

export const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
export const mac = process.platform === 'darwin';
export const shots = process.env.GITLOOM_SHOTS;
export let env, browser, context;
let seq = 0;

before(async () => {
  if (shots) fs.mkdirSync(shots, { recursive: true });
  env = await startEnv({ dir: process.env.GITLOOM_E2E_DIR, noBuild: !!process.env.GITLOOM_NO_BUILD });
  browser = await chromium.launch({ executablePath: browserExecutable() });
});
after(async () => {
  await browser?.close();
  env?.stop();
  if (env) fs.rmSync(env.dir, { recursive: true, force: true });
});
beforeEach(async () => {
  await context?.close();
  context = await browser.newContext({ viewport: { width: 2500, height: 900 }, colorScheme: 'dark', locale: 'en-US' });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await env.rpc('app.patchSettings', {
    patch: { log: { showRefNames: false, compactReferences: true, labelsOnLeft: false, showLongEdges: false, sort: 'off', columns: ['subject', 'author', 'date'], showDetails: true, showDiffPreview: false, showChangesFromParents: false, showBranchesPanel: true } },
  });
});

/** 复制一份演示仓库，用例之间互不影响。 */
export function newRepo() {
  const name = `log-${process.pid}-${++seq}`;
  fs.cpSync(path.join(env.demo, 'shop-app'), path.join(env.demo, name), { recursive: true });
  const git = (...a) => env.git(name, ...a);
  const commit = (message, file = 'extra.txt', text = message) => {
    fs.writeFileSync(path.join(env.demo, name, file), text);
    git('add', file);
    git('commit', '-q', '-m', message, '--', file);
    return git('rev-parse', 'HEAD');
  };
  const subjects = (...a) => git('log', '--format=%s', ...a).split('\n').filter(Boolean);
  return { name, git, commit, subjects, cwd: path.join(env.demo, name) };
}

export async function until(check, what = String(check), timeout = 8000) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      if (await check()) return;
      last = undefined;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw last ?? new Error(`等待超时：${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

export async function open(name, params = {}) {
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = new URL(env.url);
  url.searchParams.set('project', path.join(env.demo, name));
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  await page.goto(url.href);
  const table = page.locator('.log-table');
  await table.locator('.vl-row').first().waitFor();
  const rows = table.locator('.vl-row');
  const row = (t) => rows.filter({ hasText: t }).first();
  const ui = {
    page, errors, table, rows, row,
    subjects: () => rows.locator('.log-subject-text').allTextContents(),
    selected: () => table.locator('.vl-selected .log-subject-text').allTextContents(),
    // 点在作者列，避开图元素与链接。
    click: (t, o) => row(t).locator('.log-author-cell').click(o),
    shows: (want, what) => until(async () => JSON.stringify(await ui.subjects()) === JSON.stringify(want), what ?? JSON.stringify(want)),
    menu: (t) => page.locator('[role=menu]').last().getByRole('menuitem', { name: t }).or(page.locator('[role=menu]').last().getByRole('menuitemcheckbox', { name: t })).first(),
    files: () => page.locator('.log-changes [role=treeitem]').allTextContents(),
    details: page.locator('.log-details'),
    filter: (id) => page.locator(`[data-filter="${id}"] button`).first(),
    shot: (n) => shots && page.screenshot({ path: path.join(shots, `${n}.png`) }),
  };
  return ui;
}

export const ALL = ['HEAD', '--branches', '--remotes', '--tags', '--date-order'];
