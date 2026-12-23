/** fixup! / squash! / amend! 提交所指向的提交。 */
import { rpc } from '@/api/client';
import type { Hash, Root } from '@/api/contract';
import { takeAutosquash } from '@/features/rewrite/edit';
import { useProject } from '@/state/project';

const PREFIX = /^(?:(?:fixup|squash|amend)! )+/;
const LOOK_BACK = 300;

export const isAutosquash = (message: string) => /^(?:fixup|squash|amend)! \S/.test(message);

/** 与 git 相同：先按哈希与完整标题匹配，再按标题前缀；其他待整理的提交不作为目标。 */
export function matchTarget(message: string, commits: readonly { hash: Hash; subject: string }[]): Hash | null {
  const rest = message.split('\n')[0].replace(PREFIX, '').trim();
  if (!rest) return null;
  const plain = commits.filter((c) => !PREFIX.test(c.subject));
  const hit = plain.find((c) => c.subject === rest) ?? (/^[0-9a-f]{7,64}$/.test(rest) ? plain.find((c) => c.hash.startsWith(rest)) : undefined) ?? plain.find((c) => c.subject.startsWith(rest));
  return hit?.hash ?? null;
}

export async function squashTarget(root: Root, message: string): Promise<Hash | null> {
  const known = takeAutosquash(root, message);
  if (known) return known;
  const project = useProject.getState().project;
  if (!project) return null;
  const view = await rpc('log.open', { project: project.id, filter: { branches: ['HEAD'], roots: [root], noMerges: true }, options: { sort: 'off', showLongEdges: false } });
  try {
    return matchTarget(message, await rpc('log.rows', { viewId: view.viewId, version: view.version, from: 0, count: LOOK_BACK }));
  } finally {
    void rpc('log.close', { viewId: view.viewId }).catch(() => {});
  }
}
