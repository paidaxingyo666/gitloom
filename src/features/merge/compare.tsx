/** “比较内容”：把三方内容两两比较，在上层窗口中显示。 */
import { type ComponentType, useEffect, useState } from 'react';
import { tr } from '@/i18n';
import type { DiffRequest } from '@/services';
import { type DialogProps, openDialog } from '@/state/dialogs';
import { Dialog, EmptyState, type MenuEntry, Spinner } from '@/ui';

export interface CompareSources {
  left: string;
  base: string;
  right: string;
  /** 结果区当前内容。 */
  middle(): string;
}
type Name = 'left' | 'middle' | 'right' | 'base';

type Preview = ComponentType<{ request: DiffRequest | null; emptyText?: string; compact?: boolean }>;
const modules = import.meta.glob<{ DiffPreview: Preview }>('../diff/DiffPreview.tsx');
const load = Object.values(modules)[0] as (() => Promise<{ DiffPreview: Preview }>) | undefined;

function CompareDialog({ request, close }: DialogProps<void> & { request: DiffRequest }) {
  const [View, setView] = useState<{ c: Preview } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    load?.().then((m) => setView({ c: m.DiffPreview }), () => setFailed(true));
  }, []);
  return (
    <Dialog title={request.title} sizeKey="merge.compare" width="82vw" height="78vh" noPadding onCancel={() => close()}>
      <div className="mrg-compare">{View ? <View.c request={request} /> : failed ? <EmptyState lines={[tr('Cannot load the diff viewer', '无法载入差异查看器')]} /> : <Spinner />}</div>
    </Dialog>
  );
}

/** 合并窗口是模态的，差异必须显示在它之上，不能打开到后面的标签页里。 */
export const openCompare = (request: DiffRequest) => void (load && openDialog(CompareDialog, { request }));

export function compareMenu(fileName: string, src: CompareSources): MenuEntry[] {
  const names: Record<Name, [en: string, zh: string]> = { left: ['Left', '左侧'], middle: ['Middle', '中间'], right: ['Right', '右侧'], base: ['Base', '基线'] };
  const label = (n: Name) => tr(...names[n]);
  const item = (a: Name, b: Name, icon?: string): MenuEntry => ({
    text: tr(`${names[a][0]} and ${names[b][0]}`, `${names[a][1]}与${names[b][1]}`),
    icon,
    disabled: !load,
    run: () => {
      const text = (n: Name) => (n === 'middle' ? src.middle() : src[n]);
      const side = (n: Name) => ({ ref: { kind: 'text' as const, text: text(n), name: fileName }, title: n === 'middle' ? tr('Result', '结果') : label(n) });
      const path = fileName;
      openCompare({
        key: `merge-compare:${a}:${b}`, title: `${path} (${tr(`${names[a][0]} and ${names[b][0]}`, `${names[a][1]}与${names[b][1]}`)})`, index: 0, files: [{ root: '', path, status: 'modified', left: side(a), right: side(b) }],
      });
    },
  });
  return [{ header: tr('Compare Contents', '比较内容') }, item('left', 'middle', 'compare3LeftMiddle'), item('middle', 'right', 'compare3MiddleRight'), item('left', 'right', 'compare3LeftRight'), item('base', 'left'), item('base', 'middle'), item('base', 'right')];
}
