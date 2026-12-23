/** 冲突列表按目录分组后的行。 */
import type { ConflictFile, Root } from '@/api/contract';
import { fileKey } from '@/state/changes';
import { naturalCompare } from '@/ui/list';
import { compactChains, flatten, type TreeRow } from '@/ui/tree';

export interface ConflictNode {
  id: string;
  name: string;
  children?: ConflictNode[];
  file?: ConflictFile;
  aliases?: string[];
}

export const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1);
export const dirName = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf('/')));

const leaf = (file: ConflictFile): ConflictNode => ({ id: fileKey(file), name: baseName(file.path), file });

/** repoName 仅在涉及多个仓库时给出，此时最外层为仓库。 */
export function conflictTree(files: readonly ConflictFile[], byDirectory: boolean, repoName?: (root: Root) => string): ConflictNode[] {
  const sorted = [...files].sort((a, b) => (a.root === b.root ? naturalCompare(a.path, b.path) : naturalCompare(a.root, b.root)));
  if (!byDirectory) return sorted.map(leaf);
  const roots = new Map<Root, ConflictNode[]>();
  for (const f of sorted) {
    let level: ConflictNode[] = roots.get(f.root) ?? [];
    roots.set(f.root, level);
    let id = `d:${f.root}`;
    for (const part of f.path.split('/').slice(0, -1)) {
      id += `/${part}`;
      let dir: ConflictNode | undefined = level.find((n) => n.id === id);
      if (!dir) level.push((dir = { id, name: part, children: [] }));
      level = dir.children!;
    }
    level.push(leaf(f));
  }
  const order = (nodes: ConflictNode[]): ConflictNode[] =>
    nodes.map((n) => (n.children ? { ...n, children: order(n.children) } : n)).sort((a, b) => Number(!!a.file) - Number(!!b.file) || naturalCompare(a.name, b.name));
  const compact = (nodes: ConflictNode[]) => compactChains<ConflictNode>(order(nodes), (p, c) => ({ ...c, name: `${p.name}/${c.name}`, aliases: [...(p.aliases ?? []), p.id] }));
  return repoName ? [...roots].map(([root, nodes]) => ({ id: `r:${root}`, name: repoName(root), children: compact(nodes) })) : [...roots.values()].flatMap(compact);
}

export const conflictRows = (nodes: readonly ConflictNode[], collapsed: ReadonlySet<string>): TreeRow<ConflictNode>[] => flatten(nodes, (n) => !collapsed.has(n.id));

export function filesUnder(node: ConflictNode): ConflictFile[] {
  return node.file ? [node.file] : (node.children ?? []).flatMap(filesUnder);
}

/** 两侧都删除或子模块没有可合并的文本。 */
export const isMergeable = (f: ConflictFile) => !f.submodule && !(f.ours === 'deleted' && f.theirs === 'deleted');
