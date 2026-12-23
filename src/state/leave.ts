/** 离开当前项目或关闭窗口之前：各功能在这里登记自己的询问与收尾。 */
export type LeaveKind = 'project' | 'window';
/** 返回 false 阻止离开。失败由登记方自行处理。 */
type Guard = (kind: LeaveKind) => boolean | Promise<boolean>;

const guards: Guard[] = [];

/** 返回取消登记的函数。 */
export function beforeLeave(g: Guard): () => void {
  guards.push(g);
  return () => void guards.splice(guards.indexOf(g), 1);
}

/** 后登记的先问：叠在上层的对话框先处理。 */
export async function canLeave(kind: LeaveKind): Promise<boolean> {
  for (const g of [...guards].reverse()) if (!(await g(kind))) return false;
  return true;
}
