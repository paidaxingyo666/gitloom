// 日志的图、列、改动文件操作与签名。
// node --test tests/e2e/log-graph.test.mjs（GITLOOM_VITE 复用已运行的 vite，GITLOOM_NO_BUILD 跳过后端构建，
// GITLOOM_E2E_DIR 指定数据目录，GITLOOM_SHOTS 指定截图目录）
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { chromium } from '@playwright/test';
import { browserExecutable, startEnv } from './env.mjs';

const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const mac = process.platform === 'darwin';
const shots = process.env.GITLOOM_SHOTS;
let env, browser, context, seq = 0;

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
function newRepo() {
  const name = `logg-${process.pid}-${++seq}`;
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

async function until(check, what = String(check), timeout = 8000) {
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

async function open(name) {
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = new URL(env.url);
  url.searchParams.set('project', path.join(env.demo, name));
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

describe('图与列', () => {
  it('长边带箭头，点击箭头跳到另一端', async () => {
    const r = newRepo();
    r.git('reset', '-q', '--hard');
    r.git('checkout', '-q', '-b', 'side', 'v1.0.0');
    r.commit('Side start', 'side.txt');
    r.git('checkout', '-q', 'main');
    // 时间按秒排序，隔开一秒才能保证它排在后续提交之下。
    await new Promise((res) => setTimeout(res, 1100));
    for (let i = 0; i < 40; i++) r.git('commit', '-q', '--allow-empty', '-m', `Filler ${i}`);
    r.git('merge', '-q', '--no-ff', '-m', 'Merge side', 'side');
    const ui = await open(r.name);
    await until(async () => (await ui.subjects())[0] === 'Merge side');
    const cell = ui.row('Filler 39').locator('.log-graph');
    const box = await cell.boundingBox();
    await until(async () => (await cell.locator('path, polyline, line').count()) > 1);
    await ui.shot('arrow');
    // 第二列的向下箭头位于行底。
    await ui.page.mouse.move(box.x + 27, box.y + box.height - 5);
    await ui.page.mouse.click(box.x + 27, box.y + box.height - 5);
    await until(async () => (await ui.selected())[0] === 'Side start');
    await ui.page.locator('.log-toolbar-right').getByLabel('View Options').click();
    await ui.menu('Long Edges').click();
    // 打开后旁支的线贯穿中间每一行；超过 30 行的边两端仍带箭头。重新打开应用后仍是如此。
    const through = async (...rows) => {
      const graph = (name) => ui.row(name).locator('.log-graph').evaluate((g) => [g.querySelectorAll('polyline').length, g.querySelectorAll('line').length]);
      const middle = await Promise.all(rows.map((i) => graph(`Filler ${i}`)));
      return middle.every(([arrows, lines]) => !arrows && lines >= 4);
    };
    await until(() => through(11, 8, 5), '长边连续');
    await ui.shot('long-edges');
    await until(async () => (await env.rpc('app.settings')).log.showLongEdges === true);
    await ui.page.reload();
    await until(async () => (await ui.subjects())[0] === 'Merge side');
    await until(() => through(30, 25, 20), '重启后保持');
    assert.equal(await ui.row('Filler 39').locator('.log-graph polyline').count(), 1);
    assert.deepEqual(ui.errors, []);
  });

  it('箭头的目标尚未载入或已被过滤：只提示是哪个提交，不改变选择', async () => {
    const r = newRepo();
    r.git('reset', '-q', '--hard');
    r.git('checkout', '-q', '-b', 'side', 'v1.0.0');
    const target = r.commit('Far away', 'side.txt');
    r.git('checkout', '-q', 'main');
    await new Promise((res) => setTimeout(res, 1100));
    for (let i = 0; i < 40; i++) r.git('commit', '-q', '--allow-empty', '-m', `Filler ${i}`);
    r.git('merge', '-q', '--no-ff', '-m', 'Merge side', 'side');
    const ui = await open(r.name);
    // 小仓库会立即载入完，把应答改成“目标没有所在行”，与首屏之外的提交相同。
    await ui.page.route('**/rpc', async (route) => {
      const m = route.request().postData() ?? '';
      if (!m.includes('log.graphClick') && !m.includes('log.graphHover')) return route.continue();
      const res = await route.fetch();
      const body = await res.json();
      if (m.includes('log.graphClick')) body.ok.jumpTo = null;
      else if (body.ok.jumpTo) body.ok.jumpTo.row = null;
      await route.fulfill({ response: res, json: body });
    });
    await until(async () => (await ui.subjects())[0] === 'Merge side');
    await ui.row('Filler 38').click();
    const cell = ui.row('Filler 39').locator('.log-graph');
    await until(async () => (await cell.locator('polyline').count()) === 1);
    const box = await cell.boundingBox();
    await ui.page.mouse.click(box.x + 27, box.y + box.height - 5);
    await ui.page.getByRole('tooltip').filter({ hasText: 'Jump to "Far away" by' }).waitFor({ timeout: 8000 });
    assert.deepEqual(await ui.selected(), ['Filler 38']);
    assert.deepEqual(ui.errors, []);
  });

  it('列宽与次序在重启后保持；签名列显示状态', async () => {
    const r = newRepo();
    // 用 SSH 密钥签名，不依赖本机 gpg。
    const key = path.join(env.dir, 'sign-key');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'test', '-f', key]);
    fs.writeFileSync(`${key}.allowed`, `* ${fs.readFileSync(`${key}.pub`, 'utf8')}`);
    for (const [k, v] of [['gpg.format', 'ssh'], ['user.signingkey', `${key}.pub`], ['gpg.ssh.allowedSignersFile', `${key}.allowed`]]) r.git('config', k, v);
    r.git('commit', '-q', '--allow-empty', '-S', '--only', '-m', 'Signed commit');
    const ui = await open(r.name);
    const strip = (id) => ui.table.locator(`[data-col="${id}"]`);
    const width = async (id) => Math.round((await strip(id).boundingBox()).width);
    const before = await width('author');
    const grip = await strip('subject').locator('.vt-grip').boundingBox();
    await ui.page.mouse.move(grip.x + grip.width / 2, grip.y + 2);
    await ui.page.mouse.down();
    await ui.page.mouse.move(grip.x - 60, grip.y + 2, { steps: 5 });
    await ui.page.mouse.up();
    await until(async () => (await width('author')) > before + 40);
    const wide = await width('author');
    const from = await strip('date').boundingBox();
    const to = await strip('author').boundingBox();
    await ui.page.mouse.move(from.x + from.width / 2, from.y + 2);
    await ui.page.mouse.down();
    await ui.page.mouse.move(to.x + 10, to.y + 2, { steps: 6 });
    await ui.page.mouse.up();
    const order = () => ui.table.locator('.vt-handles [data-col], .vt-header [data-col]').evaluateAll((l) => [...new Set(l.map((e) => e.dataset.col))].filter((c) => ['subject', 'date', 'author'].includes(c)));
    await until(async () => (await order()).join() === 'subject,date,author');
    await ui.page.locator('.log-toolbar-right').getByLabel('View Options').click();
    await ui.menu('Columns').click();
    await ui.menu('GPG Signature').click();
    await ui.page.waitForTimeout(700);
    await ui.page.reload();
    await ui.rows.first().waitFor();
    assert.equal((await order()).join(), 'subject,date,author');
    assert.ok(Math.abs((await width('author')) - wide) <= 1);
    await ui.row('Signed commit').locator('.log-signature').waitFor();
    assert.equal(await ui.table.locator('.log-signature').count(), 1);
    await ui.click('Signed commit');
    await until(async () => (await ui.details.innerText()).includes('Verified GPG signature'));
    await ui.shot('columns');
  });
});

describe('改动文件操作', () => {
  /** 最后一个提交改了两个文件，未推送。 */
  function twoFiles() {
    const r = newRepo();
    r.git('reset', '-q', '--hard');
    fs.writeFileSync(path.join(r.cwd, 'a.txt'), 'a1\n');
    fs.writeFileSync(path.join(r.cwd, 'b.txt'), 'b1\n');
    r.git('add', 'a.txt', 'b.txt');
    r.git('commit', '-q', '-m', 'Two files');
    return r;
  }
  const file = (ui, name) => ui.page.locator('.log-changes [role=treeitem]', { hasText: name });

  it('菜单次序，还原与获取所选文件', async () => {
    const r = twoFiles();
    const ui = await open(r.name);
    await ui.click('Two files');
    await file(ui, 'a.txt').click({ button: 'right' });
    await ui.menu('Compare with Local').waitFor();
    await ui.shot('changes-menu');
    const items = (await ui.page.locator('[role=menu] [role^=menuitem]').allInnerTexts()).map((t) => t.split('\n')[0]);
    assert.deepEqual(items, ['Compare with Local', 'Compare Before with Local', 'Edit Source', 'Open Repository Version', 'Revert Selected Changes', 'Cherry-Pick Selected Changes', 'Extract Selected Changes to Separate Commit…', 'Drop Selected Changes', 'Create Patch…', 'Get', 'History Up to Here', 'Show Changes to Parents']);
    await ui.menu('Revert Selected Changes').click();
    await ui.page.getByRole('dialog').getByRole('button', { name: 'OK' }).click();
    await until(() => !fs.existsSync(path.join(r.cwd, 'a.txt')));
    assert.ok(fs.existsSync(path.join(r.cwd, 'b.txt')));
    await file(ui, 'a.txt').click({ button: 'right' });
    await ui.menu('Get').click();
    await ui.page.getByRole('button', { name: 'Overwrite' }).click();
    await until(() => fs.existsSync(path.join(r.cwd, 'a.txt')));
    assert.equal(fs.readFileSync(path.join(r.cwd, 'a.txt'), 'utf8'), 'a1\n');
  });

  it('丢弃所选更改改写提交；全选时不可用', async () => {
    const r = twoFiles();
    const ui = await open(r.name);
    await ui.click('Two files');
    await file(ui, 'a.txt').click();
    await file(ui, 'b.txt').click({ modifiers: [mod] });
    await file(ui, 'b.txt').click({ button: 'right' });
    assert.equal(await ui.menu('Drop Selected Changes').getAttribute('aria-disabled'), 'true');
    await ui.page.keyboard.press('Escape');
    await file(ui, 'a.txt').click();
    await file(ui, 'a.txt').click({ button: 'right' });
    await ui.menu('Drop Selected Changes').click();
    const dialog = ui.page.getByRole('dialog').getByRole('button', { name: /Drop/ });
    await until(async () => {
      if (await dialog.isVisible()) await dialog.click();
      return !r.git('show', '--format=', '--name-only', 'HEAD').includes('a.txt');
    });
    assert.equal(r.git('show', '--format=%s', '--name-only', 'HEAD').replace(/\n+/g, '\n'), 'Two files\nb.txt');
    await until(async () => (await file(ui, 'a.txt').count()) === 0);
  });

  it('分割条比例与分支面板开关在重启后保持', async () => {
    const r = newRepo();
    const ui = await open(r.name);
    const panel = ui.page.locator('.log-changes');
    const x = async () => Math.round((await panel.boundingBox()).x);
    const start = await x();
    const box = await panel.boundingBox();
    await ui.page.mouse.move(box.x - 0.5, box.y + 100);
    await ui.page.mouse.down();
    await ui.page.mouse.move(box.x - 120, box.y + 100, { steps: 5 });
    await ui.page.mouse.up();
    await until(async () => (await x()) < start - 100);
    const moved = await x();
    await ui.page.waitForTimeout(700);
    await ui.page.reload();
    await ui.rows.first().waitFor();
    await until(async () => Math.abs((await x()) - moved) <= 2);
    await ui.page.getByLabel('Hide Git Branches').click();
    await ui.page.locator('.log-branches').waitFor({ state: 'detached' });
    await ui.page.getByLabel('Show Git Branches').click();
    await ui.page.locator('.log-branches').waitFor();
  });
});
