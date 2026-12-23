// 外观核对：控件逐态的尺寸与颜色、横幅、差异底色、注解色阶、行标记、通知计时、项目弹窗。数值取自规格 09。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { isolatedGitEnv } from './fixture.mjs';
import { env, mod, open, setup, shop, shot, teardown, temp, until } from './shell-lib.mjs';

before(setup);
after(teardown);

const rgb = (hex) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;
/** 计算后的样式；颜色统一为 rgb(...)。 */
const css = (loc, ...props) => loc.evaluate((e, p) => p.map((k) => getComputedStyle(e)[k]), props);
const git = (cwd, args, date) =>
  execFileSync('git', args, { cwd, env: { ...isolatedGitEnv(env().demo), ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : null) }, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
const openFile = (page, ref, extra = {}) => page.evaluate(async ([r, x]) => void (await import('/src/services.ts')).services.openFile({ ref: { kind: 'worktree', ...r }, ...x }), [ref, extra]);

const THEMES = {
  dark: {
    btn: ['#40434A', '#D1D3D9'], primary: ['#3871E1', '#FFFFFF'], inner: '#191A1C', offBorder: '#33353B', offText: '#4C4F56', input: ['#191A1C', '#40434A'], error: '#C54E58', errorOff: '#6D3136', warning: '#A56906', warningOff: '#583E21',
    banners: { info: ['#233558', '#2E4D89'], success: ['#203B2A', '#29583C'], warning: ['#44321D', '#694820'], error: ['#56272B', '#80383E'] },
    diff: { ins: '#294436', del: '#484A4A', mod: '#385570', weak: '#25323E' },
    ann: ['#2F5194', '#22252E', '#CED0D6'], bars: { added: '#549159', modified: '#375FAD', deleted: '#868A91' },
  },
  light: {
    btn: ['#D1D3D9', '#000000'], primary: ['#3871E1', '#FFFFFF'], inner: '#F7F8F9', offBorder: '#DDDFE4', offText: '#9FA2A8', input: ['#FFFFFF', '#D1D3D9'], error: '#E4656E', errorOff: '#FFC4C5', warning: '#C28013', warningOff: '#F4CD9A',
    banners: { info: ['#F7F8FF', '#BDD3FF'], success: ['#F5FAF3', '#BBDBC2'], warning: ['#FFF6E9', '#F4CD9A'], error: ['#FFF6F5', '#FFC4C5'] },
    diff: { ins: '#BEE6BE', del: '#D6D6D6', mod: '#C2D8F2', weak: '#E7EFFA' },
    ann: ['#A1BEF7', '#F7F8FA', '#000000'], bars: { added: '#7FC784', modified: '#88ADF7', deleted: '#767A8A' },
  },
};

for (const [theme, t] of Object.entries(THEMES)) {
  test(`控件与横幅：尺寸、焦点环、错误与警告、禁用（${theme}）`, () =>
    open(async (page) => {
      const u = new URL(env().url);
      u.pathname = '/gallery.html';
      u.search = `?gallery&theme=${theme}&lang=en&platform=macos`;
      await page.goto(u.href);
      const g = page.locator('.gallery');
      const btn = (name, n = 0) => g.getByRole('button', { name, exact: true }).nth(n);
      const cancel = btn('Cancel');
      assert.deepEqual(await css(cancel, 'height', 'minWidth', 'paddingLeft', 'borderRadius', 'borderTopColor', 'color'), ['28px', '72px', '14px', '4px', ...t.btn.map(rgb)]);
      assert.deepEqual(await css(btn('Commit'), 'height', 'backgroundColor', 'color'), ['28px', ...t.primary.map(rgb)]);
      const ring = (hex) => `${rgb(hex)} 0px 0px 0px 2px`;
      await cancel.focus();
      assert.deepEqual(await css(cancel, 'borderTopColor', 'boxShadow'), [rgb(t.inner), ring('#3871E1')]);
      // 禁用的默认按钮与禁用的普通按钮外观相同，不是变灰的蓝。
      for (const b of [btn('Commit', 1), btn('Cancel', 1)]) assert.deepEqual(await css(b, 'borderTopColor', 'color', 'backgroundColor'), [rgb(t.offBorder), rgb(t.offText), 'rgba(0, 0, 0, 0)']);

      const field = (label) => g.locator('.field').filter({ has: page.getByLabel(label, { exact: true }) });
      assert.deepEqual(await css(field('plain'), 'height', 'borderRadius', 'backgroundColor', 'borderTopColor'), ['28px', '4px', ...t.input.map(rgb)]);
      await page.getByLabel('plain', { exact: true }).focus();
      assert.equal((await css(field('plain'), 'boxShadow'))[0], ring('#3871E1'));
      for (const kind of ['error', 'warning']) {
        await btn('Cancel').focus();
        assert.equal((await css(field(kind), 'boxShadow'))[0], ring(t[`${kind}Off`]), `${kind} 失焦`);
        await page.getByLabel(kind, { exact: true }).focus();
        assert.equal((await css(field(kind), 'boxShadow'))[0], ring(t[kind]), `${kind} 有焦点`);
      }
      assert.equal((await css(field('disabled'), 'borderTopColor'))[0], rgb(t.offBorder));
      for (const l of [g.getByRole('combobox', { name: 'policy' }), g.locator('.field').filter({ has: page.getByLabel('combo', { exact: true }) })]) assert.equal((await css(l, 'height'))[0], '28px');
      const box = await g.locator('.checkbox, [role=checkbox], label').filter({ hasText: 'Checked' }).first().locator('.icon, svg, img').first().boundingBox();
      assert.deepEqual([box.width, box.height], [24, 24]);

      for (const [kind, colors] of Object.entries(t.banners)) {
        const b = kind === 'info' ? g.locator('.banner:not(.banner-warning, .banner-error, .banner-success)').first() : g.locator(`.banner-${kind}`).first();
        assert.deepEqual(await css(b, 'backgroundColor', 'borderBottomColor'), colors.map(rgb), kind);
      }
      assert.equal(await g.locator('.banner-warning').getByText('Resolve…').count(), 1);
      await shot(page, `controls-${theme}`);
    }, { theme }));

  test(`差异底色、注解色阶与行标记（${theme}）`, async () => {
    const cwd = temp(`paint ${theme}`);
    git(cwd, ['init', '-q']);
    // 25 个提交各写一行：超过 21 级时最旧的几行同色。
    let text = '';
    for (let i = 1; i <= 25; i++) {
      text += `line number ${i}\n`;
      fs.writeFileSync(path.join(cwd, 'a.txt'), text);
      git(cwd, ['add', '-A']);
      git(cwd, ['commit', '-qm', `c${i}`], `2026-01-${String(i).padStart(2, '0')}T10:00:00+0800`);
    }
    const work = text.split('\n');
    work[2] = 'line changed 3';
    work.splice(9, 1);
    work.splice(15, 0, 'inserted');
    fs.writeFileSync(path.join(cwd, 'a.txt'), work.join('\n'));
    const root = cwd;
    await open(async (page) => {
      await openFile(page, { root, path: 'a.txt' }, { annotate: true });
      const cells = page.locator('[data-editor-active] .ann-cell');
      await until(async () => (await cells.count()) >= 20, '注解已显示');
      const info = await cells.evaluateAll((l) => l.map((e) => { const s = getComputedStyle(e); return [s.backgroundColor, s.fontWeight, s.color, e.classList.contains('ann-cell--last'), e.textContent]; }));
      const own = info.filter((c) => c[4]);
      const [oldest, newest] = [own[0], own[own.length - 1]];
      assert.equal(newest[0], rgb(t.ann[0]), '最新');
      assert.equal(oldest[0], rgb(t.ann[1]), '最旧');
      assert.ok(new Set(own.map((c) => c[0])).size >= 19, `色阶数 ${new Set(own.map((c) => c[0])).size}`);
      const last = info.filter((c) => c[3]);
      assert.deepEqual(last.map((c) => c.slice(1, 3)), [['700', rgb(t.ann[2])]], '只有最近一次提交的行加粗');
      assert.equal(own.filter((c) => c[1] === '700').length, 1);

      const bar = (kind) => page.locator(`[data-editor-active] .ged-lst-bar--${kind}`);
      await bar('added').waitFor();
      for (const k of ['added', 'modified']) assert.deepEqual(await css(bar(k), 'width', 'backgroundColor'), ['4px', rgb(t.bars[k])], k);
      assert.equal(await bar('deleted').evaluate((e) => getComputedStyle(e).getPropertyValue('--c').trim().toLowerCase()), t.bars.deleted.toLowerCase());
      await shot(page, `annotate-${theme}`);

      await page.evaluate(async () => {
        const { services } = await import('/src/services.ts');
        const { localDiffFile } = await import('/src/features/diff/request.ts');
        const l = (await import('/src/state/changes.ts')).useChanges.getState().snapshot.changelists.find((x) => x.changes.length);
        services.openDiff({ key: 't', title: 'x', files: l.changes.map((c) => localDiffFile(c, l.id)), index: 0 });
      });
      await page.locator('.diff-status', { hasText: '3 differences' }).waitFor();
      const [left, right] = [0, 1].map((i) => page.locator('.diff-side-body .ged').nth(i));
      const paint = (side, cls) => side.locator(`.ged-l-bg.${cls}`).evaluateAll((l) => l.map((e) => getComputedStyle(e).backgroundColor));
      // 有行内差异的块用淡化底、变化的词用底色；整块增删用底色。
      assert.deepEqual([...new Set(await paint(right, 'ged-c--modified'))], [rgb(t.diff.weak)]);
      assert.deepEqual([...new Set(await paint(right, 'ged-c--added'))], [rgb(t.diff.ins)]);
      assert.deepEqual([...new Set(await paint(left, 'ged-c--deleted'))], [rgb(t.diff.del)]);
      const word = right.locator('.ged-inline').first();
      assert.equal(await word.innerText(), 'changed');
      assert.equal((await css(word, 'backgroundColor'))[0], rgb(t.diff.mod));
      await shot(page, `diff-paint-${theme}`);
    }, { project: cwd, theme });
  });
}

test('通知计时：普通 10 秒，错误与带动作的 300 秒；窗口在后台时不计时', () =>
  open(async (page) => {
    await page.clock.install();
    const send = (n) => page.evaluate(async (x) => (await import('/src/state/notifications.ts')).notify({ ...x, actions: x.actions?.map((text) => ({ text, run: () => {} })) }), n);
    const shown = (text) => page.locator('.noti-balloon', { hasText: text }).count();
    await page.evaluate(() => (document.hasFocus = () => true));
    await send({ title: 'Plain' });
    await send({ title: 'Broken', type: 'error' });
    await send({ title: 'Choice', actions: ['Go'] });
    await until(async () => (await shown('Plain')) === 1, '已显示');
    await page.clock.runFor(9_500);
    assert.equal(await shown('Plain'), 1);
    await page.clock.runFor(1_500);
    await until(async () => (await shown('Plain')) === 0, '10 秒后收起');
    await page.clock.runFor(285_000);
    assert.deepEqual([await shown('Broken'), await shown('Choice')], [1, 1]);
    await page.clock.runFor(6_000);
    await until(async () => (await shown('Broken')) + (await shown('Choice')) === 0, '300 秒后收起');
    await page.evaluate(() => (document.hasFocus = () => false));
    await send({ title: 'Away' });
    await page.clock.runFor(60_000);
    assert.equal(await shown('Away'), 1);
    await page.evaluate(() => ((document.hasFocus = () => true), window.dispatchEvent(new Event('focus'))));
    await page.clock.runFor(9_000);
    assert.equal(await shown('Away'), 1);
    await page.clock.runFor(2_000);
    await until(async () => (await shown('Away')) === 0, '激活后 10 秒收起');
    // 收起的通知仍能在时间线里回看。
    await page.evaluate(async () => (await import('/src/actions/registry.ts')).runAction('toolWindow.notifications'));
    await page.locator('[data-tool-window="notifications"]').getByText('Broken').waitFor();
  }, { project: shop() }));

test('项目弹窗：动作、已打开与最近项目分组，键入搜索；失焦时区分色变淡', async () => {
  const other = temp('zebra 仓库');
  git(other, ['init', '-q']);
  git(other, ['commit', '-q', '--allow-empty', '-m', 'x']);
  await open(async () => {}, { project: other });
  await open(async (page) => {
    await page.locator('[data-project-widget]').click();
    const popup = page.getByRole('listbox');
    await popup.getByRole('option', { name: 'zebra' }).waitFor();
    await shot(page, 'project-popup');
    const text = await popup.innerText();
    const order = ['Open…', 'Clone Repository…', 'New Repository…', 'Open Projects', 'shop-app', 'Recent Projects', 'zebra 仓库'].map((s) => text.indexOf(s));
    assert.ok(order.every((n, i) => n >= 0 && (!i || n > order[i - 1])), `${order}\n${text}`);
    await page.keyboard.type('zeb');
    await until(async () => (await popup.getByRole('option').count()) === 1, '键入后只剩匹配项');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    const tint = page.locator('.shell-tint');
    assert.equal((await css(tint, 'opacity'))[0], '1');
    await page.evaluate(() => ((document.hasFocus = () => false), window.dispatchEvent(new Event('blur'))));
    await until(async () => (await css(tint, 'opacity'))[0] === '0.56', '失焦变淡');
  }, { project: shop() });
});

test('界面字体：中文用系统字体，英文用 Inter', async () => {
  for (const [lang, inter] of [['zh', false], ['en', true]]) {
    await open(async (page) => {
      const [font, size] = await css(page.locator('body'), 'fontFamily', 'fontSize');
      assert.equal(font.includes('Inter'), inter, font);
      if (!inter) assert.match(font, /^-apple-system.*Microsoft YaHei UI/);
      assert.equal(size, '13px');
    }, { project: shop(), lang });
  }
});

test('行标记：输入、撤销与磁盘重载后都与重新全量比较的结果一致', () => {
  const cwd = temp('marks');
  git(cwd, ['init', '-q']);
  const base = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`);
  const file = path.join(cwd, 'a.txt');
  fs.writeFileSync(file, `${base.join('\n')}\n`);
  git(cwd, ['add', '-A']);
  git(cwd, ['commit', '-qm', 'x']);
  return open(async (page) => {
    await openFile(page, { root: cwd, path: 'a.txt' });
    const content = page.locator('[data-editor-active] .cm-content');
    await content.waitFor();
    const marks = () => page.locator('[data-editor-active] .ged-lst-bar').evaluateAll((l) => l.map((e) => /--(added|modified|deleted)/.exec(e.className)[1]));
    /** 把编辑器当前内容写盘后由 git 重新比较。 */
    const expected = () =>
      git(cwd, ['diff', '--no-ext-diff', '-U0', '--', 'a.txt']).split('\n').filter((l) => l.startsWith('@@')).map((l) => {
        const [, a = '1', b = '1'] = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(l);
        return a === '0' ? 'added' : b === '0' ? 'deleted' : 'modified';
      });
    const consistent = async (what, want) => {
      await page.keyboard.press(`${mod}+s`);
      await until(async () => JSON.stringify(await marks()) === JSON.stringify(expected()), what);
      assert.deepEqual(expected(), want, what);
    };
    const line = (n) => content.locator('.cm-line', { hasText: new RegExp(`^line ${n}$`) });
    await line(5).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' edited');
    await consistent('改一行', ['modified']);
    await line(10).click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('new');
    await consistent('加一行', ['modified', 'added']);
    await line(15).click();
    await page.keyboard.press('Home');
    await page.keyboard.press('Shift+ArrowDown');
    await page.keyboard.press('Delete');
    await consistent('删一行', ['modified', 'added', 'deleted']);
    await page.keyboard.press(`${mod}+z`);
    await consistent('撤销删除', ['modified', 'added']);
    // 整个文件由别的程序改写。
    const next = [...base];
    next[0] = 'first';
    next.splice(20, 2);
    next.push('tail');
    fs.writeFileSync(file, `${next.join('\n')}\n`);
    await content.locator('.cm-line', { hasText: /^first$/ }).waitFor();
    await until(async () => JSON.stringify(await marks()) === JSON.stringify(expected()), '重载后');
    assert.deepEqual(expected(), ['modified', 'deleted', 'added']);
  }, { project: cwd });
});
