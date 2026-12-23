// 目录属主不同（dubious ownership）：经确认写入 safe.directory 后恢复。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { button, dialog, env, open, setup, shop, shot, teardown } from './shell-lib.mjs';

const gitconfig = () => path.join(env().demo, 'gitconfig');

before(async () => {
  await setup();
  // git 的自测开关：把所有仓库都当作其他用户所有。后端需在此环境下重新启动。
  process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1';
  const { startEnv } = await import('./env.mjs');
  const old = env();
  second = await startEnv({ noBuild: true, dir: old.dir });
  old.stop();
  Object.assign(old, { url: second.url, rpc: second.rpc, stop: second.stop });
});
let second;
after(teardown);

test('拒绝后不改配置，信任后项目可用', () =>
  open(async (page) => {
    await dialog(page).getByText('owned by a different user').waitFor();
    await shot(page, 'untrusted');
    await button(page, 'Cancel').click();
    assert.ok(!fs.readFileSync(gitconfig(), 'utf8').includes('directory'));
    await page.locator('.titlebar').getByRole('button', { name: 'Version Control' }).click();
    await button(page, 'Trust Repository').click();
    await page.locator('[data-tool-window="git"]').getByText('Add page 12').first().waitFor();
    assert.ok(fs.readFileSync(gitconfig(), 'utf8').includes(shop()));
  }, { project: shop() }));
