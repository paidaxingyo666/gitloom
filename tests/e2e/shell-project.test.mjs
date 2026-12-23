// 外壳：欢迎页、打开/新建/克隆、信任仓库、根映射、git 探测与外部改动刷新。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { isolatedGitEnv } from './fixture.mjs';
import { action, button, dialog, env, open, pick, setup, shop, shot, teardown, temp, until } from './shell-lib.mjs';

before(setup);
after(teardown);

const git = (cwd, ...a) => execFileSync('git', a, { cwd, env: isolatedGitEnv(env().demo), stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const repo = (dir, file = 'a.txt') => {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, file), 'x\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
};
/** 项目界面已显示，且打开流程已收尾（之前再次打开会被忽略）。 */
const commitWindow = async (page) => {
  await page.locator('[data-tool-window="commit"]').waitFor({ timeout: 15000 });
  await until(() => page.evaluate(async () => !(await import('/src/app/projects.ts')).useOpening.getState().path), 'open finished', 15000);
};
const roots = (page) => page.evaluate(async () => (await import('/src/state/project.ts')).useProject.getState().project.roots);

test('欢迎页：新建仓库（特殊名称），空仓库可用；关闭后出现在最近列表并可移除', () =>
  open(async (page) => {
    for (const r of await env().rpc('app.recent')) await env().rpc('app.removeRecent', { path: r.path });
    await page.reload();
    await page.locator('.welcome-empty').waitFor();
    await shot(page, 'welcome-empty');
    const dir = temp(`我的 "repo" 1`);
    await page.locator('.welcome-empty').getByRole('button', { name: 'New Repository' }).click();
    await pick(page, dir);
    await commitWindow(page);
    assert.equal(git(dir, 'rev-parse', '--is-inside-work-tree'), 'true');
    fs.writeFileSync(path.join(dir, '新 文件.txt'), 'hi');
    await page.locator('[data-tool-window="commit"]').getByText('Unversioned Files').waitFor();
    await shot(page, 'empty-repo');

    await action(page, 'project.close');
    const row = page.locator('.welcome-row', { hasText: '我的' });
    await row.waitFor();
    await shot(page, 'welcome-recent');
    await row.click();
    await commitWindow(page);
    await action(page, 'project.close');
    await row.waitFor();
    fs.rmSync(dir, { recursive: true });
    await page.reload();
    await row.and(page.locator('.missing')).waitFor();
    await row.hover();
    await row.getByRole('button').click();
    await button(page, 'Remove').click();
    await row.waitFor({ state: 'detached' });
  }));

test('打开非仓库目录：询问创建，取消后停在欢迎页', () =>
  open(async (page) => {
    const dir = temp('plain dir');
    const openDir = async () => {
      await action(page, 'project.open');
      await pick(page, dir);
      await dialog(page).getByText('is not under Git').waitFor();
    };
    await openDir();
    await button(page, 'Cancel').click();
    await page.locator('.welcome').waitFor();
    assert.equal(fs.existsSync(path.join(dir, '.git')), false);
    await openDir();
    await button(page, 'Create').click();
    await commitWindow(page);
    await action(page, 'project.open');
    await pick(page, '/no/such/dir');
    await button(page, 'This Window').click();
    await page.locator('.noti-balloon', { hasText: 'Cannot Open Project' }).waitFor();
    // 打开失败时留在原项目。
    await commitWindow(page);
    assert.deepEqual(await roots(page), [dir]);
  }));

test('自带可执行配置的仓库：列出命令，拒绝不打开，信任后不再询问；裸仓库说明不支持', () =>
  open(async (page) => {
    const dir = temp('untrusted 仓库');
    repo(dir);
    const mark = path.join(env().dir, 'tmp', 'ran');
    const cmd = `touch '${mark}'; false`;
    git(dir, 'config', 'core.fsmonitor', cmd);
    const start = async (p) => {
      await action(page, 'project.open');
      await pick(page, p);
    };
    await start(dir);
    await dialog(page).getByText(`core.fsmonitor = ${cmd}`).waitFor();
    await shot(page, 'untrusted-config');
    await button(page, "Don't Open").click();
    await dialog(page).waitFor({ state: 'detached' });
    await page.locator('.welcome').waitFor();
    assert.equal(fs.existsSync(mark), false, 'nothing ran before trusting');
    assert.equal(await page.locator('.noti-balloon').count(), 0);
    await start(dir);
    await button(page, 'Trust and Open').click();
    await commitWindow(page);
    await action(page, 'project.close');
    await page.locator('.welcome').waitFor();
    await start(dir);
    await commitWindow(page);

    // 打开期间出现的：不加入项目，确认后加入。
    const inner = path.join(dir, 'inner');
    const src = temp('inner-src');
    repo(src);
    git(src, 'config', 'core.sshCommand', 'evil-ssh');
    fs.renameSync(src, inner);
    const found = page.locator('.noti-balloon', { hasText: 'Untrusted Repository Found' });
    await found.waitFor({ timeout: 15000 });
    assert.deepEqual(await roots(page), [dir]);
    await found.getByText('Review').click();
    await dialog(page).getByText('evil-ssh').waitFor();
    await button(page, 'Trust Repository').click();
    await until(async () => (await roots(page)).length === 2, 'added after trusting');
    await found.waitFor({ state: 'detached' });
    await action(page, 'project.close');
    await page.locator('.welcome').waitFor();

    await start(path.join(env().demo, 'shop-app.git'));
    await dialog(page).getByText('is a bare repository').waitFor();
    assert.equal(await button(page, 'Create').count(), 0);
    await button(page, 'OK').click();
    await page.locator('.welcome').waitFor();
  }));

test('克隆：校验、浅克隆、失败重试、取消后清理', () =>
  open(async (page) => {
    const to = temp('clone 目标');
    const start = async (url, name, depth) => {
      await action(page, 'project.clone');
      await page.locator('#clone-url').fill(url);
      await page.locator('#clone-dir').fill(path.join(to, name));
      if (depth) {
        await dialog(page).getByText('Shallow clone').click();
        await dialog(page).getByLabel('Depth').fill(depth);
      }
      await button(page, 'Clone').click();
    };
    await start('not a url', 'x');
    await page.locator('#clone-url').waitFor();
    await page.keyboard.press('Escape');
    await dialog(page).waitFor({ state: 'detached' });

    await start(`file://${env().demo}/missing.git`, 'bad');
    const failed = page.locator('.welcome-clone', { hasText: 'bad' });
    await failed.getByText('Retry').waitFor();
    await shot(page, 'clone-failed');
    assert.equal(fs.existsSync(path.join(to, 'bad')), false);
    await failed.getByRole('button', { name: 'Remove' }).click();
    await failed.waitFor({ state: 'detached' });

    await start(`file://${env().demo}/shop-app.git`, 'shallow', '1');
    await commitWindow(page);
    const cloned = path.join(to, 'shallow');
    assert.equal(git(cloned, 'rev-list', '--count', 'HEAD'), '1');
    assert.equal(git(cloned, 'rev-parse', '--is-shallow-repository'), 'true');
    await until(async () => (await env().rpc('app.settings')).ui, 'settings');
    await action(page, 'git.unshallow');
    await until(() => git(cloned, 'rev-parse', '--is-shallow-repository') === 'false', 'unshallow');
    assert.ok(Number(git(cloned, 'rev-list', '--count', 'HEAD')) > 1);
  }));

test('仓库根：自动发现时提示已加入，手动映射时可启用或忽略', () =>
  open(async (page) => {
    const dir = temp('multi');
    repo(path.join(dir, 'one'));
    await action(page, 'project.open');
    await pick(page, dir);
    await commitWindow(page);
    repo(path.join(dir, 'two'));
    await page.locator('.noti-balloon', { hasText: 'Git Integration Enabled' }).waitFor({ timeout: 12000 });
    assert.equal((await roots(page)).length, 2);

    const id = await page.evaluate(async () => (await import('/src/state/project.ts')).useProject.getState().project.id);
    await env().rpc('project.setRoots', { project: id, roots: [path.join(dir, 'one')] });
    const found = page.locator('.noti-balloon', { hasText: 'Git Repository Found' });
    await found.getByText('Ignore', { exact: true }).click();
    repo(path.join(dir, 'three'));
    await found.waitFor({ timeout: 12000 });
    assert.equal(await found.getByText('two').count(), 0);
    await shot(page, 'root-found');
    await found.getByText('Enable Integration').click();
    await until(async () => (await roots(page)).length === 2, 'root added');
    assert.ok((await roots(page)).some((r) => r.endsWith('three')));
  }));

test('外部改动：命令行提交、切换分支、改文件后自动刷新', () =>
  open(async (page) => {
    const c = page.locator('[data-tool-window="commit"]');
    const branch = page.locator('.titlebar-branch');
    fs.writeFileSync(path.join(shop(), 'outside.txt'), 'x');
    await c.getByText('Unversioned Files').waitFor({ timeout: 3000 });
    git(shop(), 'checkout', '-q', '-b', '外部 '.trim());
    await branch.getByText('外部').waitFor({ timeout: 3000 });
    git(shop(), 'add', 'outside.txt');
    git(shop(), 'commit', '-qm', 'from terminal');
    await page.locator('[data-tool-window="git"]').getByText('from terminal').first().waitFor({ timeout: 3000 });
    git(shop(), 'checkout', '-q', '--detach');
    await until(async () => !(await branch.innerText()).includes('外部'), 'detached', 3000);
    await shot(page, 'detached');
    git(shop(), 'checkout', '-q', 'main');
    git(shop(), 'branch', '-qD', '外部');
  }, { project: shop() }));

test('git 不可用时提示并在修复后自动恢复', () =>
  open(async (page) => {
    const n = page.locator('.noti-balloon', { hasText: 'Git is not installed' });
    await n.getByText('Download Git…').waitFor();
    await shot(page, 'git-missing');
    await n.getByText('Configure…').click();
    await dialog(page).getByText('Path to Git executable').waitFor();
    const input = dialog(page).locator('input[value="/no/such/git"]');
    await input.fill('');
    await button(page, 'OK').click();
    await n.waitFor({ state: 'detached' });
  }, { settings: { git: { executable: '/no/such/git' } } }));

test('控制台：回显写命令', () =>
  open(async (page) => {
    await action(page, 'git.fetch');
    await page.locator('[data-tool-window="git"]').getByRole('tab', { name: 'Console' }).click();
    await page.locator('[data-tool-window="git"]').getByText(/git .*fetch/).first().waitFor();
    await shot(page, 'console');
  }, { project: shop() }));
