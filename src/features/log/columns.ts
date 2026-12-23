import { tr } from '@/i18n';

/** 列的默认次序；提交列总是显示。 */
export const COLUMN_IDS = ['subject', 'author', 'date', 'hash', 'signature'] as const;

export const columnTitle = (id: string): string =>
  ({ subject: tr('Subject', '主题'), author: tr('Author', '作者'), date: tr('Date', '日期'), hash: tr('Hash', '哈希'), signature: tr('GPG Signature', 'GPG 签名') })[id] ?? id;
