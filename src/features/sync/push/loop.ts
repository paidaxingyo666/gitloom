/** 推送—更新—重推的循环规则（IDEA GitPushOperation）。依赖由调用方注入，便于测试。 */
import type { PushResult, PushSpec, Root, UpdateResult } from '@/api/contract';
import type { UpdateStatus } from '../updateTexts';
import type { PushOutcome } from './texts';

const MAX_ATTEMPTS = 10;

export interface LoopDeps {
  push(specs: PushSpec[]): Promise<{ results: PushResult[]; output: string }>;
  /** 已设置自动更新。 */
  autoUpdate(): boolean;
  /** 弹出 Push Rejected；取消返回 null。 */
  ask(rejected: PushResult[]): Promise<{ method: 'merge' | 'rebase' } | null>;
  /** 自动更新时采用的方式。 */
  defaultMethod(): 'merge' | 'rebase';
  /** 更新全部仓库；asked 表示风险已在对话框里问过。 */
  update(method: 'merge' | 'rebase', asked: boolean): Promise<{ status: UpdateStatus; result: UpdateResult }>;
}

export async function pushLoop(specs: PushSpec[], force: boolean, deps: LoopDeps): Promise<PushOutcome> {
  const results = new Map<Root, PushResult>();
  const received = new Map<Root, UpdateResult['updated'][number]>();
  let output = '';
  let left = specs;
  let method: 'merge' | 'rebase' | null = null;
  const done = (updateStatus?: UpdateStatus): PushOutcome => ({ results: [...results.values()], received: [...received.values()], updateStatus, output });

  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    const r = await deps.push(left);
    output += r.output;
    for (const x of r.results) results.set(x.root, mergeResult(results.get(x.root), x));
    const rejected = r.results.filter((x) => x.status === 'rejectedNoFf');
    const fatal = r.results.some((x) => x.status === 'error' || x.status === 'rejectedOther' || x.status === 'rejectedStale' || x.status === 'notPushed');
    if (fatal || !rejected.length || force || rejected.some((x) => !x.canUpdate)) return done();

    let asked = method !== null;
    if (!method) {
      if (deps.autoUpdate()) method = deps.defaultMethod();
      else {
        const c = await deps.ask(rejected);
        if (!c) return done();
        method = c.method;
        asked = true;
      }
    }
    const u = await deps.update(method, asked);
    for (const x of u.result.updated) {
      const old = received.get(x.root);
      received.set(x.root, old ? { ...x, from: old.from, commits: old.commits + x.commits, files: Math.max(old.files, x.files) } : x);
    }
    // 出现过冲突时即使已全部解决也不自动重推，由用户核对后再推。
    if (u.status !== 'success' && u.status !== 'nothing') return done(u.status);
    left = specs.filter((s) => rejected.some((x) => x.root === s.root));
  }
  return done();
}

/** 重推后以新结果为准，但保留先前已推送的标签。 */
function mergeResult(old: PushResult | undefined, next: PushResult): PushResult {
  if (!old?.pushedTags.length) return next;
  return { ...next, pushedTags: [...new Set([...old.pushedTags, ...next.pushedTags])] };
}
