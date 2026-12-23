/** 单元测试用的仓库数据；名称前的 `*` 表示收藏。 */
import type { RepoInfo } from '@/api/contract';

interface Spec {
  branch?: string | null;
  local?: string[];
  remote?: string[];
  tags?: string[];
  recent?: string[];
}

export function repo(name: string, s: Spec = {}): RepoInfo {
  const parse = (n: string) => ({ name: n.replace(/^\*/, ''), favorite: n.startsWith('*'), hash: 'a'.repeat(40), time: 0 });
  return {
    root: `/p/${name}`, name, fresh: false, state: s.branch === null ? 'detached' : 'normal', head: 'a'.repeat(40), branch: s.branch === undefined ? 'main' : s.branch,
    localBranches: (s.local ?? []).map(parse),
    remoteBranches: (s.remote ?? []).map(parse).map((b) => ({ ...b, remote: b.name.split('/')[0], shortName: b.name.slice(b.name.indexOf('/') + 1) })),
    tags: (s.tags ?? []).map(parse).map((t) => ({ ...t, annotated: false })),
    remotes: [...new Set((s.remote ?? []).map((n) => n.replace(/^\*/, '').split('/')[0]))].map((n) => ({ name: n, url: `git@x:${n}.git` })),
    recentBranches: s.recent ?? [], worktrees: [], submodules: [], isSubmodule: false, shallow: false, conflictCount: 0,
  };
}
