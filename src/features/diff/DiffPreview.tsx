/**
 * 可嵌入任何面板的差异预览（日志右下、搁置、贮藏、推送、历史等）。
 * request 变化时更新内容；为 null 时显示 emptyText。查看器设置按 request.place（或 key 前缀）分别记忆。
 */
import type { DiffRequest } from '@/services';
import { tr } from '@/i18n';
import { EmptyState } from '@/ui';
import { DiffPanel } from './Panel';
import { placeOf } from './settings';

export interface DiffPreviewProps {
  request: DiffRequest | null;
  emptyText?: string;
  /** 工具栏只留导航按钮，其余收进齿轮菜单。 */
  compact?: boolean;
}

export function DiffPreview({ request, emptyText, compact }: DiffPreviewProps) {
  if (!request?.files.length) return <EmptyState className="diff-empty" lines={[emptyText ?? tr('Select a file to view the diff', '选择文件以查看差异')]} />;
  const place = placeOf(request);
  return <DiffPanel key={place} request={request} place={place} lockable compact={compact} />;
}
