/**
 * 后台检查传入提交（IDEA 的 LS_REMOTE 策略）：启动时一次，之后每 20 分钟，只比较哈希，不获取对象，也从不弹窗。
 * 开启自动 fetch 后由后端定时获取，这里不再重复请求。
 */
import { create } from 'zustand';
import { rpc } from '@/api/client';
import type { LocalBranch, RepoInfo, Root, Settings } from '@/api/contract';
import { useProject } from '@/state/project';
import { getSettings, useSettingsStore } from '@/state/settings';

const INTERVAL = 20 * 60_000;
const enabled = (s: Settings) => !s.git.autoFetch && s.ui['sync.checkIncoming'] !== false;

interface State {
  /** 键为仓库 + 上游名，值为判定时本地记录的上游哈希；哈希一变即说明已经获取过，判定作废。 */
  unfetched: Record<string, string>;
  lastCheck: number | null;
}

export const useIncoming = create<State>(() => ({ unfetched: {}, lastCheck: null }));

const key = (root: Root, upstream: string) => `${root}\u0000${upstream}`;
const upstreamHash = (repo: RepoInfo, b: LocalBranch) => repo.remoteBranches.find((r) => r.name === b.tracking?.upstream)?.hash;

/** 该分支在远程有尚未获取的提交（数量未知，界面只画图标）。 */
export function isUnfetched(s: State, repo: RepoInfo, b: LocalBranch): boolean {
  if (!b.tracking || b.tracking.gone) return false;
  const seen = s.unfetched[key(repo.root, b.tracking.upstream)];
  return seen !== undefined && seen === upstreamHash(repo, b);
}

/** 正在检查的项目；切换项目后旧请求不应挡住新项目的首次检查。 */
let running: string | null = null;

async function check(): Promise<void> {
  const { project, repos } = useProject.getState();
  const roots = repos.filter((r) => r.remotes.length > 0).map((r) => r.root);
  if (!project || running === project.id || !roots.length || !enabled(getSettings())) return;
  running = project.id;
  try {
    const found = await rpc('sync.checkIncoming', { roots });
    if (useProject.getState().project?.id !== project.id) return;
    const unfetched: State['unfetched'] = {};
    for (const { root, branches } of found) {
      const repo = repos.find((r) => r.root === root)!;
      for (const b of repo.localBranches) {
        const h = branches.includes(b.name) && b.tracking && upstreamHash(repo, b);
        if (h) unfetched[key(root, b.tracking!.upstream)] = h;
      }
    }
    useIncoming.setState({ unfetched, lastCheck: Date.now() });
  } catch {
    // 离线或服务器不可达时静默，下个周期再试。
  } finally {
    if (running === project.id) running = null;
  }
}

/** 随项目切换启停定时器。 */
export function startIncomingChecks() {
  let timer: ReturnType<typeof setInterval> | undefined;
  let current: string | null = null;
  const restart = () => {
    const s = useProject.getState();
    const id = s.ready ? (s.project?.id ?? null) : null;
    if (id === current) return;
    current = id;
    clearInterval(timer);
    useIncoming.setState({ unfetched: {}, lastCheck: null });
    if (!id) return;
    void check();
    timer = setInterval(() => void check(), INTERVAL);
  };
  useProject.subscribe(restart);
  restart();
  // 关闭自动 fetch 或重新启用检查后立即检查一次；停用后不再显示过期的结果。
  useSettingsStore.subscribe((s, old) => {
    if (!current || !s.settings || !old.settings || enabled(s.settings) === enabled(old.settings)) return;
    if (enabled(s.settings)) void check();
    else useIncoming.setState({ unfetched: {} });
  });
}
