// 外壳：分支控件各状态、进行中操作的按钮组、后台任务取消。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { isolatedGitEnv } from './fixture.mjs';
import { action, button, dialog, env, open, setup, shot, teardown, temp, until } from './shell-lib.mjs';

before(setup);
after(teardown);

const run = (cwd, ok, ...a) => {
  try {
    return execFileSync('git', a, { cwd, env: { ...isolatedGitEnv(env().demo), GIT_EDITOR: 'true' }, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  } catch (e) {
    if (ok) throw e;
  }
};

test('分支控件与合并、变基、拣选、还原按钮组', () => {
  const dir = temp('state');
  const git = (...a) => run(dir, true, ...a);
  const conflict = (...a) => run(dir, false, ...a);
  const write = (s) => fs.writeFileSync(path.join(dir, 'a.txt'), s);
  const commit = (s, m) => (write(s), git('add', '-A'), git('commit', '-qm', m));
  git('init', '-q');
  commit('0\n', 'base');
  git('checkout', '-qb', 'feature');
  commit('feature\n', 'on feature');
  git('checkout', '-q', 'main');
  commit('main\n', 'on main');
  git('tag', 'v9');
  commit('main 2\n', 'second');
  return open(async (page) => {
    const widget = page.locator('.titlebar-branch');
    const expect = async (text, want) => {
      await until(async () => (await widget.innerText()).trim().startsWith(text), text);
      const ops = async () => (await page.locator('.titlebar').getByRole('button').evaluateAll((l) => l.map((b) => b.getAttribute('aria-label') ?? ''))).filter((t) => /^(Resolve|Continue|Abort|Skip|Revert)/.test(t));
      await until(async () => JSON.stringify(await ops()) === JSON.stringify(want), `${text}: ${want}`);
    };
    await expect('main', []);
    conflict('merge', 'feature');
    await expect('Merging main', ['Resolve Conflicts…', 'Abort Merge']);
    await shot(page, 'merging');
    await page.locator('.titlebar').getByRole('button', { name: 'Abort Merge' }).click();
    if (await dialog(page).waitFor({ timeout: 1500 }).then(() => true, () => false)) await dialog(page).getByRole('button', { name: /Abort/ }).click();
    await expect('main', []);
    conflict('rebase', 'feature');
    await expect('Rebasing main', ['Continue Rebase', 'Abort Rebase']);
    git('rebase', '--abort');
    conflict('cherry-pick', 'feature');
    await expect('Cherry-picking in main', ['Resolve Conflicts…', 'Abort Cherry-Pick']);
    // 与 IDEA 一致：冲突全部解决后“解决冲突”换成“继续拣选”。
    write('merged\n');
    git('add', 'a.txt');
    await expect('Cherry-picking in main', ['Continue Cherry-Pick', 'Abort Cherry-Pick']);
    git('cherry-pick', '--abort');
    conflict('revert', '--no-edit', 'HEAD~1');
    await expect('Reverting in main', ['Resolve Conflicts…', 'Abort Revert']);
    git('revert', '--abort');
    git('checkout', '-q', 'v9');
    await expect('v9', []);
    git('checkout', '-q', '--detach', 'feature');
    await expect(git('rev-parse', '--short=8', 'HEAD').slice(0, 7), []);
  }, { project: dir });
});

test('克隆无响应的服务器：立即显示进度，取消后无残留', () =>
  open(async (page) => {
    const sockets = new Set();
    const server = net.createServer((s) => sockets.add(s.on('error', () => {})));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}/x.git`;
    const to = temp('cancel');
    try {
      await action(page, 'project.clone');
      await page.locator('#clone-url').fill(url);
      await page.locator('#clone-dir').fill(path.join(to, 'x'));
      await button(page, 'Clone').click();
      const row = page.locator('.welcome-clone');
      await row.getByRole('progressbar').waitFor();
      const running = () => run(to, false, '--version') && execFileSync('ps', ['-axo', 'command']).toString().includes(url);
      await until(running, 'git running');
      await row.getByRole('button', { name: 'Cancel' }).click();
      await button(page, 'Cancel Cloning').click();
      await row.waitFor({ state: 'detached' });
      await until(() => !running(), 'git stopped');
      assert.equal(fs.existsSync(path.join(to, 'x')), false);
    } finally {
      sockets.forEach((s) => s.destroy());
      server.close();
    }
  }));

test('外观：跟随系统主题、激活态、选中失焦变灰、双击头部最大化、多任务列表', () =>
  open(async (page) => {
    const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
    await page.evaluate(async () => (await import('/src/state/settings.ts')).patchSettings({ appearance: { theme: 'system' } }));
    await page.emulateMedia({ colorScheme: 'dark' });
    await until(async () => (await theme()) === 'dark', 'follows system');
    await page.emulateMedia({ colorScheme: 'light' });
    await until(async () => (await theme()) === 'light', 'follows system back');

    const log = page.locator('[data-tool-window="git"]');
    const row = log.locator('.vl-row', { hasText: 'Add page 12' }).first();
    await row.click();
    const bg = () => row.evaluate((e) => getComputedStyle(e, '::before').backgroundColor);
    const icon = (n) => page.locator('.stripe-btn').nth(n).locator('.stripe-icon').evaluate((e) => getComputedStyle(e).backgroundColor);
    const focused = await bg();
    await page.mouse.move(640, 790);
    assert.equal(await icon(2), 'rgb(56, 113, 225)');
    await page.locator('[data-tool-window="commit"] [role=tree]').focus();
    await until(async () => (await bg()) !== focused, 'selection turns gray');
    assert.equal(await icon(0), 'rgb(56, 113, 225)');
    assert.notEqual(await icon(2), 'rgb(56, 113, 225)');

    await log.locator('.tw-title, .tw-header').first().dblclick();
    await until(async () => !(await page.locator('[data-tool-window="commit"]').isVisible()), 'maximized');
    await log.locator('.tw-title, .tw-header').first().dblclick();
    await until(() => page.locator('[data-tool-window="commit"]').isVisible(), 'restored');

    await page.evaluate(async () => {
      const { runTask } = await import('/src/state/tasks.ts');
      for (const t of ['Task one', 'Task two']) void runTask(t, () => new Promise(() => {}));
    });
    const bar = page.locator('.statusbar');
    await bar.getByRole('progressbar').first().waitFor({ timeout: 300 });
    await bar.getByRole('button', { name: /Show all/i }).click();
    for (const t of ['Task one', 'Task two']) await page.getByText(t).last().waitFor();
    await shot(page, 'tasks');
  }, { project: path.join(env().demo, 'shop-app') }));
