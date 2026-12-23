/** 项目的全部作者：用于用户过滤与“我的提交”高亮的生效条件。 */
import { useEffect } from 'react';
import { create } from 'zustand';
import { rpc } from '@/api/client';
import type { Person, ProjectId } from '@/api/contract';
import { useProject } from '@/state/project';
import { standardName, userFilterName } from './format';

const useUsers = create<{ project: ProjectId | null; count: number }>(() => ({ project: null, count: 0 }));

export const loadUsers = (): Promise<Person[]> => {
  const project = useProject.getState().project;
  return project ? rpc('log.users', { project: project.id }) : Promise.resolve([]);
};

/** 排序去重后的显示名。 */
export async function userNames(): Promise<string[]> {
  const names = new Set((await loadUsers()).map(userFilterName));
  return [...names].sort((a, b) => a.localeCompare(b));
}

const REFRESH = 30_000;
/** 不同作者数；仓库变化后稍晚更新即可。 */
export function useUserCount(enabled: boolean): number {
  const project = useProject((s) => s.project?.id ?? null);
  const heads = useProject((s) => s.repos.map((r) => r.head).join());
  useEffect(() => {
    if (!enabled || !project) return;
    let alive = true;
    const load = () =>
      loadUsers().then(
        (l) => alive && useUsers.setState({ project, count: new Set(l.map(standardName)).size }),
        () => {},
      );
    void load();
    // 首次可能只读到最近的提交，完整历史载入后再取一次。
    const t = setTimeout(load, REFRESH);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [enabled, project, heads]);
  return useUsers((s) => (s.project === project ? s.count : 0));
}
