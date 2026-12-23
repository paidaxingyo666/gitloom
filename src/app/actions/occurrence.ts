import { itemsUnder } from '@/ui/changes';
import type { ChangeItem, ChangesTreeController } from '@/ui/changes';

export const OCCURRENCE = {
  next: { mac: 'Mod+Alt+Down', win: 'Ctrl+Alt+Down' },
  previous: { mac: 'Mod+Alt+Up', win: 'Ctrl+Alt+Up' },
};
export const QUICK_PREVIEW = { mac: 'Space', win: 'Space' };

/** 下一个/上一个文件；到头为 null，与 IDEA 一样不回绕。 */
export function occurrence(tree: ChangesTreeController, dir: 1 | -1): ChangeItem | null {
  const nodes = tree.selectedNodes();
  const last = nodes[nodes.length - 1];
  // 选中目录或分组等于选中其下全部文件，下一处应是其中第一个，而不是跳过整个目录。
  const inside = dir > 0 && last && !last.item ? itemsUnder([last])[0] : undefined;
  return inside ?? tree.neighbor(dir);
}

export function goOccurrence(tree: ChangesTreeController, dir: 1 | -1) {
  const item = occurrence(tree, dir);
  if (item) tree.selectItem(item);
}
