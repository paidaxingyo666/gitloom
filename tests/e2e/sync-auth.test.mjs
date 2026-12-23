// HTTP 登录与 SSH 提问：真实的 git http-backend；ssh 由脚本代替。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { startGitHttp } from './git-http.mjs';
import { app, bare, base, button, call, dialog, env, file, loaded, other, reset, setup, shot, teardown, toast, until, upToRemote, withPage } from './sync-lib.mjs';

let server;
before(async () => {
  await setup();
  server = await startGitHttp(env.demo, (u, p) => u === 'bob' && p === 'good');
});
after(async () => {
  server?.stop();
  await teardown();
});
afterEach(() => {
  app('remote', 'set-url', 'origin', file('shop-app.git', ''));
  for (const k of ['core.sshCommand', 'credential.helper']) app('config', '--replace-all', k, 'x'), app('config', '--unset-all', k);
});

const login = (page) => page.getByText('Log In to 127.0.0.1').first().waitFor();
const user = (page) => dialog(page).getByLabel('Username:');
const password = (page) => dialog(page).getByLabel('Password:');
const noDialog = (page) => until(async () => !(await page.locator('[role=dialog]').count()), 'no dialog');
const useHttp = () => app('remote', 'set-url', 'origin', `${server.url}/shop-app.git`);
const fetched = () => until(() => app('rev-parse', 'origin/main') === base.remote, 'fetched');

describe('http', () => {
  it('没有窗口时发出的登录请求，在之后打开的窗口里显示', async () => {
    reset();
    useHttp();
    const fetching = env.rpc('sync.fetch', { roots: [file('shop-app', '')] }).catch((e) => e);
    await until(async () => (await env.rpc('app.interactions')).length === 1, 'login requested');
    await withPage(async (page) => {
      await login(page);
      await button(page, 'Cancel').click();
      await fetching;
      await noDialog(page);
      assert.deepEqual(await env.rpc('app.interactions'), []);
    });
  });

  it('后台检查遇到需要登录的远程：请求被拒绝，但不弹出登录框也不报错', async () => {
    reset();
    useHttp();
    const denied = [];
    await withPage(
      async (page) => {
        await until(() => denied.length === 1, '启动时检查过一次');
        await page.clock.runFor(21 * 60_000);
        await until(() => denied.length === 2, '20 分钟后再次检查');
        await page.waitForTimeout(500);
        assert.deepEqual(await env.rpc('app.interactions'), []);
        assert.equal(await page.locator('[role=dialog], .noti-balloon').count(), 0);
      },
      {
        init: async (page) => {
          await page.clock.install();
          page.on('requestfinished', (r) => r.url().endsWith('/rpc') && r.postData()?.includes('"sync.checkIncoming"') && denied.push(r));
        },
      },
    );
  });

  it('推送弹出登录框：密码错误再问一次，成功后不再询问', async () => {
    reset();
    upToRemote();
    useHttp();
    await withPage(async (page) => {
      // 启动时的后台检查不能弹框。
      await page.waitForTimeout(600);
      assert.equal(await page.locator('[role=dialog]').count(), 0);
      await call(page, 'openPush');
      await loaded(page);
      await button(page, 'Push').click();
      await login(page);
      assert.equal(await user(page).evaluate((e) => e === document.activeElement), true);
      await shot(page, 'login-dark');
      await button(page, 'Log In').click();
      await until(async () => (await user(page).getAttribute('aria-invalid')) === 'true', 'username required');
      await user(page).fill('bob');
      await password(page).fill('wrong');
      await password(page).press('Enter');
      await page.getByText('Authentication failed. Check the username and password.').waitFor();
      await shot(page, 'login-failed-dark');
      assert.equal(await user(page).inputValue(), 'bob');
      assert.equal(await password(page).evaluate((e) => e === document.activeElement), true);
      await password(page).fill('good');
      await password(page).press('Enter');
      await toast(page, /Pushed 2 commits to origin\/main/);
      assert.equal(bare('rev-parse', 'main'), app('rev-parse', 'main'));
      // 本次运行内已记住。
      other('push', '-q', 'origin', 'HEAD:refs/heads/e2e-more');
      await call(page, 'fetch');
      await until(() => app('branch', '-r').includes('origin/e2e-more'), 'fetched silently');
      assert.equal(await page.locator('[role=dialog]').count(), 0);
      const saved = () => env.rpc('app.settings').then((v) => JSON.stringify(v));
      await until(async () => (await saved()).includes('bob'), 'user name stored');
      assert.ok(!(await saved()).includes('good"'), 'password is never stored');
    });
  });

  it('取消登录即取消操作；不记住时下次仍询问', async () => {
    reset();
    useHttp();
    await withPage(async (page) => {
      // 改密码使前一用例记住的凭据失效。
      server.stop();
      server = await startGitHttp(env.demo, (u, p) => u === 'amy' && p === 'p w"密');
      useHttp();
      await call(page, 'fetch');
      await login(page);
      await page.keyboard.press('Escape');
      await toast(page, 'Fetch canceled');
      await noDialog(page);
      await call(page, 'updateProject');
      await button(page, 'OK').click();
      await login(page);
      await button(page, 'Cancel').click();
      await toast(page, 'Update canceled');
      for (let i = 0; i < 2; i++) {
        await call(page, 'fetch');
        await login(page);
        await user(page).fill('amy');
        await password(page).fill('p w"密');
        await dialog(page).getByText('Remember until exit').click();
        await button(page, 'Log In').click();
        await noDialog(page);
        await toast(page, 'Fetch successful');
      }
      await fetched();
    });
  });

  it('已配置凭据助手但未启用：默认选择助手，之后不再询问', async () => {
    reset();
    useHttp();
    app('config', 'credential.helper', '!f() { test "$1" = get && printf \'username=amy\\npassword=p w"密\\n\'; }; f');
    await env.trust(file('shop-app', ''));
    await withPage(
      async (page) => {
        await call(page, 'fetch');
        await login(page);
        assert.equal(await dialog(page).getByRole('radio', { name: 'Use credentials helper' }).isChecked(), true);
        assert.equal(await user(page).isDisabled(), true);
        await shot(page, 'login-helper-dark');
        await button(page, 'Log In').click();
        await fetched();
        assert.equal((await env.rpc('app.settings')).git.useCredentialHelper, true);
        await call(page, 'fetch');
        await toast(page, 'Fetch successful');
        assert.equal(await page.locator('[role=dialog]').count(), 0);
      },
      { git: { useCredentialHelper: false } },
    );
  });

  it('两次都失败时给出身份验证错误', async () => {
    reset();
    useHttp();
    await withPage(
      async (page) => {
        await call(page, 'fetch');
        for (const text of ['输入凭据', '身份验证失败，请检查用户名和密码。']) {
          await dialog(page).getByText(text).waitFor();
          await dialog(page).getByLabel('用户名：').fill('x');
          await dialog(page).getByLabel('密码：').fill('y');
          await shot(page, 'login-zh-light');
          await button(page, '登录').click();
        }
        await toast(page, '获取失败：身份验证错误');
        await noDialog(page);
      },
      { lang: 'zh', theme: 'light' },
    );
  });
});

describe('ssh', { skip: process.platform === 'win32' }, () => {
  /** 与 ssh 相同的提问顺序；口令为 good 时执行远程命令。 */
  const useSsh = () => {
    // 文件名须为 ssh，否则 git 会先用 -G 探测它的种类。
    const script = path.join(env.dir, 'fake dir', 'ssh');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(
      script,
      `#!/bin/sh
a=$("$SSH_ASKPASS" "The authenticity of host 'example.com (1.2.3.4)' can't be established.
ED25519 key fingerprint is SHA256:abcdef.
Are you sure you want to continue connecting (yes/no/[fingerprint])? ") || exit 255
[ "$a" = yes ] || { echo "Host key verification failed." >&2; exit 255; }
for i in 1 2 3; do
  a=$("$SSH_ASKPASS" "Enter passphrase for key '/home/li lei/.ssh/id_ed25519': ")
  [ "$a" = good ] && { for c; do :; done; eval "$c"; exit; }
done
echo "git@example.com: Permission denied (publickey)." >&2
exit 255
`,
      { mode: 0o755 },
    );
    app('config', 'core.sshCommand', `'${script}'`);
    app('remote', 'set-url', 'origin', `ssh://git@example.com${file('shop-app.git', '')}`);
  };

  it('确认主机后输入口令；口令错误重新询问；记住后不再问', async () => {
    reset();
    useSsh();
    await env.trust(file('shop-app', ''));
    await withPage(async (page) => {
      await call(page, 'fetch');
      await dialog(page).getByText('SSH Confirmation').waitFor();
      await dialog(page).getByText('SHA256:abcdef').waitFor();
      await shot(page, 'ssh-host-dark');
      await button(page, 'Yes').click();
      const phrase = dialog(page).getByLabel('Passphrase:');
      await phrase.fill('bad');
      await phrase.press('Enter');
      await page.getByText('Incorrect passphrase. Try again.').waitFor();
      await shot(page, 'ssh-passphrase-dark');
      await phrase.fill('good');
      await phrase.press('Enter');
      await fetched();
      other('push', '-q', 'origin', 'HEAD:refs/heads/e2e-ssh');
      await call(page, 'fetch');
      await button(page, 'Yes').click();
      await until(() => app('branch', '-r').includes('origin/e2e-ssh'), 'fetched with remembered passphrase');
      await noDialog(page);
    });
  });

  it('拒绝主机时显示 ssh 的原因；关闭口令框立即结束', async () => {
    reset();
    useSsh();
    await env.trust(file('shop-app', ''));
    await withPage(async (page) => {
      await call(page, 'fetch');
      await button(page, 'No').click();
      await toast(page, /Host key verification failed/);
      // 前一用例记住的口令换成别的密钥路径后不再适用。
      const script = path.join(env.dir, 'fake dir', 'ssh');
      fs.writeFileSync(script, fs.readFileSync(script, 'utf8').replace('id_ed25519', 'other'));
      await call(page, 'fetch');
      await button(page, 'Yes').click();
      await dialog(page).getByLabel('Passphrase:').waitFor();
      await page.keyboard.press('Escape');
      await toast(page, 'Fetch canceled');
      await noDialog(page);
    });
  });

  it('经 SSH 克隆：确认主机、输入口令后完成', async () => {
    useSsh();
    const command = app('config', 'core.sshCommand');
    app('config', '--global', 'core.sshCommand', command);
    const to = path.join(env.dir, `ssh clone ${Date.now()}`);
    try {
      await withPage(async (page) => {
        await page.evaluate(async () => void (await import('/src/actions/registry.ts')).runAction('project.clone'));
        await page.locator('#clone-url').fill(`ssh://git@example.com${file('shop-app.git', '')}`);
        await page.locator('#clone-dir').fill(to);
        await button(page, 'Clone').click();
        await dialog(page).getByText('SSH Confirmation').waitFor();
        await button(page, 'Yes').click();
        // 前面的用例可能已记住口令。
        const phrase = dialog(page).getByLabel('Passphrase:');
        const done = () => fs.existsSync(path.join(to, '.git/index'));
        await until(async () => done() || (await phrase.count()), 'passphrase or done');
        if (!done()) {
          await phrase.fill('good');
          await phrase.press('Enter');
        }
        await until(done, 'cloned');
        await noDialog(page);
      });
    } finally {
      app('config', '--global', '--unset', 'core.sshCommand');
    }
  });
});
