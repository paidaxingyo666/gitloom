/** 仓库自带的配置会让 git 执行命令时，打开前请用户确认；后端在确认之前不会对它运行 git。 */
import { RpcError, rpc, toRpcError } from '@/api/client';
import type { ProjectInfo, UntrustedRepository } from '@/api/contract';
import { tr } from '@/i18n';
import { notify, notifyError, removeNotification } from '@/state/notifications';
import { useProject } from '@/state/project';
import { confirm } from '@/ui';
import { displayPath } from './paths';
import './repoTrust.css';

async function ask(repositories: UntrustedRepository[], okText: string, cancelText: string): Promise<boolean> {
  const r = await confirm({
    title: tr('Trust This Repository?', '是否信任此仓库？'),
    message: (
      <>
        <p className="trust-text">{tr('Its Git configuration runs the commands below as soon as the repository is used. Open it only if you trust the source.', '仓库自带的 Git 配置会在使用仓库时执行下列命令。请只在信任其来源时打开。')}</p>
        <div className="trust-list" tabIndex={0} aria-label={tr('Commands', '命令')}>
          {repositories.map((repo) => (
            <section key={repo.root}>
              <div className="trust-root">{displayPath(repo.root)}</div>
              {repo.items.map((i, n) => (
                <div key={n} className="mono trust-item" title={displayPath(i.file)}>
                  <span className="secondary">{i.key} = </span>
                  {i.value}
                </div>
              ))}
            </section>
          ))}
        </div>
      </>
    ),
    type: 'warning',
    okText,
    cancelText,
  });
  if (!r) return false;
  await rpc('project.trustConfig', { repositories: repositories.map(({ root, fingerprint }) => ({ root, fingerprint })) });
  return true;
}

/** 执行会打开仓库的命令；需要信任时先询问再重试，用户拒绝则以 canceled 失败。 */
export async function withTrust<T>(run: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await run();
    } catch (e) {
      const err = toRpcError(e);
      if (err.code !== 'untrustedConfig') throw e;
      if (!(await ask(err.details.repositories, tr('Trust and Open', '信任并打开'), tr("Don't Open", '不打开')))) throw new RpcError({ code: 'canceled', message: err.message });
    }
  }
}

const KEY = 'git.untrustedRoots';

/** 项目打开期间出现的这类仓库不加入项目，只提示。 */
export function initTrustWatch() {
  let shown = '';
  useProject.subscribe((s, prev) => {
    if (s.project === prev.project) return;
    const list = s.project?.untrustedRoots ?? [];
    const id = list.length ? JSON.stringify([s.project!.id, list]) : '';
    if (id === shown) return;
    shown = id;
    if (!id) return removeNotification(KEY);
    const p = s.project!;
    notify({
      type: 'warning',
      key: KEY,
      title: tr('Untrusted Repository Found', '发现不受信任的仓库'),
      content: list.map((r) => displayPath(r.root)).join('\n'),
      actions: [{ text: tr('Review…', '查看…'), run: () => review(p, list) }],
    });
  });
}

async function review(p: ProjectInfo, list: UntrustedRepository[]) {
  try {
    if (!(await ask(list, tr('Trust Repository', '信任仓库'), tr('Cancel', '取消')))) return;
    // 变化经 project.changed 广播回来。
    if (useProject.getState().project?.id === p.id) await rpc('project.rescan', { project: p.id });
  } catch (e) {
    notifyError(tr('Failed to Trust Repository', '无法信任仓库'), e);
  }
}
