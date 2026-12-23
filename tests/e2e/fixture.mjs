// 生成演示/测试仓库。用法：node tests/e2e/fixture.mjs <目标目录>
// 所有 git 调用使用隔离的全局配置，不读写用户的 ~/.gitconfig。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function isolatedGitEnv(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const cfg = path.join(dir, 'gitconfig');
  if (!fs.existsSync(cfg)) {
    fs.writeFileSync(cfg, '[user]\n\tname = 李雷\n\temail = lilei@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n[protocol "file"]\n\tallow = always\n[core]\n\tautocrlf = false\n');
  }
  return { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1' };
}

export function createFixture(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const env = isolatedGitEnv(dir);
  let clock = Math.floor(Date.now() / 1000) - 40 * 86400;
  const people = [['李雷', 'lilei@example.com'], ['Han Meimei', 'han@example.com'], ['Alex Chen', 'alex@example.com']];
  const repo = (name) => {
    const cwd = path.join(dir, name);
    fs.mkdirSync(cwd, { recursive: true });
    const git = (...args) => {
      clock += 3600;
      return execFileSync('git', args, { cwd, env: { ...env, GIT_AUTHOR_DATE: `${clock} +0800`, GIT_COMMITTER_DATE: `${clock} +0800` }, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
    };
    const write = (p, t) => {
      const f = path.join(cwd, p);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, t);
    };
    const commit = (msg, who = 0) => {
      git('add', '-A');
      git('-c', `user.name=${people[who][0]}`, '-c', `user.email=${people[who][1]}`, 'commit', '-q', '-m', msg);
      return git('rev-parse', 'HEAD');
    };
    git('init', '-q');
    return { cwd, git, write, commit };
  };

  const r = repo('shop-app');
  const bare = path.join(dir, 'shop-app.git');
  const service = (extra = '') => `import { http } from './http';\n\nexport interface Order {\n  id: string;\n  total: number;\n  items: Item[];\n}\n\nexport interface Item {\n  sku: string;\n  price: number;\n  count: number;\n}\n\nexport function total(items: Item[]): number {\n  let sum = 0;\n  for (const item of items) {\n    sum += item.price * item.count;\n  }\n  return sum;\n}\n\nexport async function loadOrder(id: string): Promise<Order> {\n  const res = await http.get(\`/orders/\${id}\`);\n  return res.data;\n}\n${extra}`;
  r.write('README.md', '# Shop App\n\nA small demo project.\n');
  r.write('src/http.ts', "export const http = {\n  async get(url: string) {\n    const r = await fetch(url);\n    return { data: await r.json() };\n  },\n};\n");
  r.write('src/order.ts', service());
  r.commit('Initial commit');
  r.write('src/main.ts', "import { loadOrder } from './order';\n\nloadOrder('1').then(console.log);\n");
  r.write('文档/设计说明.md', '# 设计说明\n\n订单服务的整体结构。\n');
  r.commit('Add entry point and 设计说明');
  r.write('package.json', '{\n  "name": "shop-app",\n  "version": "1.0.0"\n}\n');
  r.commit('Add package.json', 1);
  r.git('tag', '-a', 'v1.0.0', '-m', 'Release 1.0.0');

  r.git('checkout', '-q', '-b', 'feature/discount');
  r.write('src/discount.ts', 'export function discount(total: number, rate: number) {\n  return total * (1 - rate);\n}\n');
  r.commit('Add discount calculation', 1);
  r.write('src/discount.ts', 'export function discount(total: number, rate: number) {\n  if (rate < 0 || rate > 1) throw new Error("bad rate");\n  return total * (1 - rate);\n}\n');
  r.commit('Validate discount rate', 1);
  r.git('checkout', '-q', 'main');
  r.write('src/order.ts', service('\nexport function isEmpty(order: Order) {\n  return order.items.length === 0;\n}\n'));
  r.commit('feat: add isEmpty helper\n\nUsed by the checkout page to hide the submit button.\nSee also #42.', 2);
  r.git('merge', '-q', '--no-ff', '-m', "Merge branch 'feature/discount'", 'feature/discount');

  r.git('checkout', '-q', '-b', 'feature/payment');
  r.write('src/payment/alipay.ts', "export const name = 'alipay';\n");
  r.commit('支付：接入支付宝');
  r.write('src/payment/wechat.ts', "export const name = 'wechat';\n");
  r.commit('支付：接入微信支付');
  r.git('checkout', '-q', 'main');
  for (let i = 1; i <= 12; i++) {
    r.write(`src/pages/page${i}.ts`, `export const title = 'Page ${i}';\nexport const order = ${i};\n`);
    r.commit(`Add page ${i}`, i % 3);
  }
  r.git('mv', 'src/http.ts', 'src/httpClient.ts');
  r.write('src/order.ts', fs.readFileSync(path.join(r.cwd, 'src/order.ts'), 'utf8').replace("'./http'", "'./httpClient'"));
  r.commit('Rename http.ts to httpClient.ts', 2);

  r.git('checkout', '-q', '-b', 'conflict/totals');
  r.write('src/order.ts', fs.readFileSync(path.join(r.cwd, 'src/order.ts'), 'utf8').replace('sum += item.price * item.count;', 'sum += Math.round(item.price * item.count * 100) / 100;').replace('id: string;\n  total', 'id: string;\n  createdAt: Date;\n  total'));
  r.commit('Round totals to cents', 1);
  r.git('checkout', '-q', 'main');
  r.write('src/order.ts', fs.readFileSync(path.join(r.cwd, 'src/order.ts'), 'utf8').replace('sum += item.price * item.count;', 'sum += item.price * item.count * (item.taxRate ?? 1);').replace('  count: number;\n', '  count: number;\n  taxRate?: number;\n'));
  r.commit('Apply tax rate when summing');
  r.git('tag', 'v1.1.0');

  execFileSync('git', ['clone', '-q', '--bare', r.cwd, bare], { env });
  r.git('remote', 'add', 'origin', bare);
  r.git('fetch', '-q', 'origin');
  for (const b of ['main', 'feature/payment', 'feature/discount', 'conflict/totals']) r.git('branch', '-q', '--set-upstream-to', `origin/${b}`, b);

  // 远程领先两个提交
  const other = path.join(dir, 'other-clone');
  execFileSync('git', ['clone', '-q', bare, other], { env });
  const og = (...a) => execFileSync('git', a, { cwd: other, env, stdio: ['ignore', 'pipe', 'pipe'] });
  fs.writeFileSync(path.join(other, 'CHANGELOG.md'), '# Changelog\n\n- 1.1.0\n');
  og('add', '-A'); og('commit', '-q', '-m', 'Add changelog');
  fs.appendFileSync(path.join(other, 'CHANGELOG.md'), '- 1.0.0\n');
  og('add', '-A'); og('commit', '-q', '-m', 'Extend changelog'); og('push', '-q');

  // 本地领先两个提交
  r.write('src/util/format.ts', 'export const yuan = (n: number) => `¥${n.toFixed(2)}`;\n');
  r.commit('Add currency formatter');
  r.write('src/util/date.ts', 'export const today = () => new Date().toISOString().slice(0, 10);\n');
  r.commit('Add date helper');

  r.write('src/pages/page3.ts', "export const title = 'Stashed';\nexport const order = 3;\n");
  r.git('stash', 'push', '-q', '-m', 'WIP page 3');

  // 工作区改动：修改（多块）、删除、重命名、新增、未版本、空格与中文文件名、图片
  const order = fs.readFileSync(path.join(r.cwd, 'src/order.ts'), 'utf8');
  r.write('src/order.ts', order.replace('  let sum = 0;', '  // 累加每一项的小计\n  let sum = 0;').replace('  return res.data;', '  if (!res.data) throw new Error(`Order ${id} not found`);\n  return res.data;').replace('export function isEmpty', 'export function isEmptyOrder'));
  fs.rmSync(path.join(r.cwd, 'src/pages/page12.ts'));
  r.write('README.md', '# Shop App\n\nA small demo project for orders.\n\n## Usage\n\nnpm start\n');
  r.write('文档/设计说明.md', '# 设计说明\n\n订单服务的整体结构与支付流程。\n');
  r.git('mv', 'src/pages/page11.ts', 'src/pages/pageEleven.ts');
  r.write('src/new feature.ts', 'export const fresh = true;\n');
  r.git('add', 'src/new feature.ts');
  r.write('notes/待办.txt', '1. 写测试\n');
  r.write('notes/draft.md', 'draft\n');
  fs.writeFileSync(path.join(r.cwd, 'logo.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC', 'base64'));

  const b = repo('shop-api');
  b.write('go.mod', 'module shop\n\ngo 1.25\n');
  b.write('main.go', 'package main\n\nfunc main() {\n\tprintln("hello")\n}\n');
  b.commit('Initial API');
  b.write('main.go', 'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println("hello")\n}\n');
  b.commit('Use fmt');
  b.git('branch', 'feature/payment');
  b.write('main.go', 'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println("hello, shop")\n}\n');
  return { dir, app: r.cwd, api: b.cwd, bare };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(createFixture(path.resolve(process.argv[2] ?? 'demo')), null, 2));
}
