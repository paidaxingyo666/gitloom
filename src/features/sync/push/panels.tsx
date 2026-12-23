/** 按需载入其他功能的面板，打开 Push 对话框时不必等待编辑器代码。 */
import { lazy } from 'react';

export const DiffPreview = lazy(() => import('@/features/diff/DiffPreview').then((m) => ({ default: m.DiffPreview })));
export const CommitDetailsPanel = lazy(() => import('@/features/log/CommitDetailsPanel').then((m) => ({ default: m.CommitDetailsPanel })));
