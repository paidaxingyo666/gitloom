// 控制台、签名口令、HTTP 克隆（含子模块）、子模块与 LFS：都用真实的 git，在界面里走一遍。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { isolatedGitEnv } from './fixture.mjs';
import { startGitHttp } from './git-http.mjs';
import { action, button, dialog, env, open, setup, shot, teardown, temp, until } from './shell-lib.mjs';

const unix = process.platform !== 'win32';
const hasLfs = (() => {
  try {
    return !!execFileSync('git', ['lfs', 'version'], { stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return false;
  }
})();
let server;
before(async () => {
  await setup();
  server = await startGitHttp(env().demo, (u, p) => u === 'bob' && p === 'good');
});
after(async () => {
  server?.stop();
  await teardown();
});

const git = (cwd, ...a) => execFileSync('git', a, { cwd, env: isolatedGitEnv(env().demo), stdio: ['ignore', 'pipe', 'pipe'] }).toString().trimEnd();
function repo(name, files = {}) {
  const cwd = temp(name);
  git(cwd, 'init', '-q');
  for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(cwd, f), t);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', 'base');
  return cwd;
}
const toast = (page, text) => page.getByText(text).first().waitFor();
const change = (page, name) => page.locator('.cmt-tree').getByRole('treeitem').filter({ hasText: name }).first();
const consoleText = async (page) => (await page.evaluate(async () => (await import('/src/features/console/store.ts')).useConsole.getState().entries)).map((e) => e.text).join('\n');
async function commit(page, name, message) {
  if ((await change(page, name).getAttribute('aria-checked')) !== 'true') await change(page, name).locator('.tr-check').click();
  // 首次载入完成前消息框只读，此时的按键会被忽略。
  await page.locator('.cmt-message .cm-content:not([aria-readonly])').click();
  await page.keyboard.press('ControlOrMeta+KeyA');
  await page.keyboard.type(message);
  await page.locator('.cmt-buttons-main').getByRole('button', { name: 'Commit', exact: true }).first().click();
}

it('控制台：写命令与推送、获取的命令行和输出可查；凭据不出现，进度不逐行堆积', async () => {
  const cwd = temp('console repo');
  git(cwd, 'clone', '-q', path.join(env().demo, 'shop-app.git'), '.');
  git(cwd, 'branch', '-q', '--set-upstream-to=origin/main');
  git(cwd, 'remote', 'set-url', 'origin', server.url.replace('://', '://bob:good@') + '/shop-app.git');
  fs.writeFileSync(path.join(cwd, 'new.txt'), 'x\n');
  git(cwd, 'add', '-A');
  await open(async (page) => {
    await commit(page, 'new.txt', 'from console test');
    await until(() => git(cwd, 'log', '-1', '--format=%s') === 'from console test', 'committed');
    await action(page, 'git.fetch');
    await until(async () => /git .*fetch/.test(await consoleText(page)), 'fetch 已回显');
    await action(page, 'git.push');
    await until(async () => (await page.locator('.push-tree').count()) && !(await page.locator('.push-tree .spinner').count()), 'push dialog');
    await button(page, 'Push').click();
    await until(() => git(path.join(env().demo, 'shop-app.git'), 'log', '-1', '--format=%s', 'main') === 'from console test', 'pushed');
    await until(async () => /git .*push/.test(await consoleText(page)) && /refs\/heads\/main:refs\/heads\/main\t/.test(await consoleText(page)), '推送的命令与输出可查');
    const text = await consoleText(page);
    assert.ok(/git .*commit/.test(text));
    // 地址里写了口令的命令（克隆）在回显中只留用户名。
    await env().rpc('project.clone', { url: `${server.url.replace('://', '://bob:good@')}/shop-app.git`, parentDir: temp('masked'), directoryName: 'x' });
    const all = JSON.stringify(await env().rpc('app.console', {}));
    assert.match(all, /clone .*bob:.*@127/);
    assert.ok(!all.includes('good') && !text.includes('good'), all);
    assert.ok(!/\d+% \(\d+\/\d+\)/.test(text), text);
    await page.locator('[data-tool-window="git"]').getByRole('tab', { name: 'Console' }).click();
    const view = page.locator('.console .cm-content');
    await view.getByText(/git .*push/).first().waitFor();
    // 每条命令带时间与工作目录。
    assert.match(await view.innerText(), /\d{2}:\d{2}:\d{2}[\s\S]*console repo/);
    await shot(page, 'console-credentials');
  }, { project: cwd });
});

it('签名需要口令时在应用内输入：错误重问，取消则不提交', { skip: !unix }, async () => {
  const cwd = repo('signed', { 'a.txt': '1\n' });
  const gpg = path.join(temp('bin'), 'gpg.sh');
  // 与没有终端的 gpg 行为一致：普通方式报告打不开 pinentry，loopback 方式从标准输入读口令。
  fs.writeFileSync(gpg, `#!/bin/sh
case "$*" in
  *loopback*) read -r p; cat >/dev/null; [ "$p" = "open sesame" ] || { echo "[GNUPG:] FAILURE sign 67108875" >&2; exit 2; } ;;
  *) cat >/dev/null; echo "[GNUPG:] FAILURE sign 83918950" >&2; echo "gpg: signing failed: Inappropriate ioctl for device" >&2; exit 2 ;;
esac
echo '[GNUPG:] SIG_CREATED ' >&2
printf -- '-----BEGIN PGP SIGNATURE-----\\n\\nx\\n-----END PGP SIGNATURE-----\\n'
`, { mode: 0o755 });
  git(cwd, 'config', 'gpg.program', gpg);
  git(cwd, 'config', 'commit.gpgSign', 'true');
  git(cwd, 'config', 'user.signingKey', 'li@example.com');
  await env().trust?.(cwd);
  fs.writeFileSync(path.join(cwd, 'a.txt'), '2\n');
  await open(async (page) => {
    await commit(page, 'a.txt', 'signed');
    const box = dialog(page);
    await box.getByText('Enter passphrase for GPG key li@example.com').waitFor();
    await button(page, 'Cancel').click();
    await toast(page, 'Commit signing failed');
    assert.equal(git(cwd, 'rev-list', '--count', 'HEAD'), '1');
    await commit(page, 'a.txt', 'signed');
    await box.getByText('GPG Key Passphrase').waitFor();
    await box.locator('input[type=password]').fill('wrong');
    await box.locator('input[type=password]').press('Enter');
    await box.locator('.cred-failed').waitFor();
    await shot(page, 'gpg-passphrase');
    await box.locator('input[type=password]').fill('open sesame');
    await box.locator('input[type=password]').press('Enter');
    await until(() => git(cwd, 'cat-file', 'commit', 'HEAD').includes('gpgsig'), 'signed');
    assert.ok(!(await consoleText(page)).includes('sesame'));
  }, { project: cwd });
});

describe('子模块', () => {
  /** 带一个子模块的裸仓库，子模块地址为同目录下的相对路径。 */
  function withSubmodule(name) {
    const demo = env().demo;
    for (const n of [`${name}-lib`, name]) git(demo, 'init', '-q', '--bare', `${n}.git`);
    const lib = repo(`${name} lib`, { 'lib.txt': 'one\n' });
    git(lib, 'push', '-q', path.join(demo, `${name}-lib.git`), 'HEAD:main');
    const main = repo(`${name} main`, { 'main.txt': 'main\n' });
    git(main, 'remote', 'add', 'origin', path.join(demo, `${name}.git`));
    git(main, 'submodule', 'add', '-q', `../${name}-lib.git`, 'vendor/lib');
    git(main, 'commit', '-qm', 'Add submodule');
    git(main, 'push', '-qu', 'origin', 'HEAD:main');
    return { main, lib, sub: path.join(main, 'vendor/lib') };
  }

  it('经 HTTP 登录克隆带子模块的仓库', async () => {
    withSubmodule('httpsub');
    const to = path.join(temp('http clone'), 'got');
    await open(async (page) => {
      await action(page, 'project.clone');
      await page.locator('#clone-url').fill(`${server.url}/httpsub.git`);
      await page.locator('#clone-dir').fill(to);
      await button(page, 'Clone').click();
      await page.getByText('Log In to 127.0.0.1').first().waitFor();
      await dialog(page).getByLabel('Username:').fill('bob');
      await dialog(page).getByLabel('Password:').fill('good');
      await button(page, 'Log In').click();
      // 子模块与主仓库同一主机，不再问第二次。
      await until(() => fs.existsSync(path.join(to, 'vendor/lib/lib.txt')), '子模块已检出', 20000);
      await page.locator('[data-tool-window="commit"]').waitFor({ timeout: 20000 });
      await until(async () => (await page.evaluate(async () => (await import('/src/state/project.ts')).useProject.getState().repos.length)) === 2, '子模块作为独立仓库');
      assert.equal(git(to, 'status', '--porcelain'), '');
    });
  });

  it('指针差异、独立提交、更新项目把游离的子模块带到父仓库记录的提交', async () => {
    const { main, lib, sub } = withSubmodule('flow');
    const first = git(sub, 'rev-parse', 'HEAD');
    git(sub, 'checkout', '-q', '-B', 'work');
    fs.writeFileSync(path.join(sub, 'lib.txt'), 'two\n');
    await open(async (page) => {
      await commit(page, 'lib.txt', 'In submodule');
      await until(() => git(sub, 'log', '-1', '--format=%s') === 'In submodule', '子模块自己的提交');
      const second = git(sub, 'rev-parse', 'HEAD');
      assert.equal(git(main, 'log', '-1', '--format=%s'), 'Add submodule');
      // 父仓库随即显示指针改动，差异内容为两个哈希。
      const pointer = page.locator('.cmt-tree').getByRole('treeitem').filter({ hasText: 'vendor' }).last();
      await pointer.waitFor();
      await pointer.dblclick();
      await page.locator('.cm-content', { hasText: first }).first().waitFor();
      await page.locator('.cm-content', { hasText: second }).first().waitFor();
      await page.getByRole('tab', { name: 'Commit: lib (Submodule)' }).waitFor();
      await shot(page, 'submodule-pointer');
      git(main, 'add', 'vendor/lib');
      git(main, 'commit', '-qm', 'Bump');
      // 远程推进子模块与指针，本地子模块处于游离状态。
      git(sub, 'push', '-q', 'origin', 'HEAD:main');
      git(main, 'push', '-q', 'origin', 'HEAD:main');
      git(lib, 'pull', '-q', path.join(env().demo, 'flow-lib.git'), 'main');
      fs.writeFileSync(path.join(lib, 'lib.txt'), 'three\n');
      git(lib, 'commit', '-qam', 'Three');
      git(lib, 'push', '-q', path.join(env().demo, 'flow-lib.git'), 'HEAD:main');
      const third = git(lib, 'rev-parse', 'HEAD');
      const other = path.join(temp('flow other'), 'x');
      git(env().demo, 'clone', '-q', '--recurse-submodules', 'flow.git', other);
      git(path.join(other, 'vendor/lib'), 'fetch', '-q');
      git(path.join(other, 'vendor/lib'), 'checkout', '-q', third);
      git(other, 'commit', '-qam', 'Bump to three');
      git(other, 'push', '-q', 'origin', 'HEAD:main');
      git(sub, 'checkout', '-q', '--detach');
      await action(page, 'git.update');
      await button(page, 'OK').click();
      await until(() => git(main, 'log', '-1', '--format=%s') === 'Bump to three', '父仓库已更新', 20000);
      await until(() => git(sub, 'rev-parse', 'HEAD') === third, '子模块已更新', 20000);
      assert.equal(git(main, 'status', '--porcelain'), '');
    }, { project: main });
  });
});

it('LFS：大文件不警告，差异显示真实内容而不是指针', { skip: !hasLfs }, async () => {
  const cwd = temp('lfs');
  git(cwd, 'init', '-q');
  git(cwd, 'lfs', 'install', '--local');
  git(cwd, 'config', 'lfs.repositoryformatversion', '0');
  git(cwd, 'lfs', 'track', '*.dat');
  fs.writeFileSync(path.join(cwd, 'big.dat'), 'old content\n');
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', 'base');
  assert.ok(git(cwd, 'show', 'HEAD:big.dat').startsWith('version https://git-lfs'));
  fs.writeFileSync(path.join(cwd, 'big.dat'), 'new content\n');
  await env().trust?.(cwd);
  await open(async (page) => {
    await change(page, 'big.dat').dblclick();
    await page.locator('.cm-content', { hasText: 'old content' }).first().waitFor();
    await page.locator('.cm-content', { hasText: 'new content' }).first().waitFor();
    assert.equal(await page.getByText('git-lfs').count(), 0);
    fs.writeFileSync(path.join(cwd, 'big.dat'), 'x'.repeat(2 * 1024 * 1024));
    await commit(page, 'big.dat', 'big');
    await until(() => git(cwd, 'log', '-1', '--format=%s') === 'big', '直接提交，没有大文件警告');
  }, { project: cwd, settings: { git: { warnAboutLargeFiles: true, largeFileLimitMb: 1 } } });
});
