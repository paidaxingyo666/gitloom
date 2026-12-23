/** 数量文案与确认框正文。 */
import { tr } from '@/i18n';

const changesEn = (n: number, zero: string) => (n === 0 ? zero : n === 1 ? '1 change' : `${n} changes`);
const conflictsEn = (n: number, zero: string) => (n === 0 ? zero : n === 1 ? '1 conflict' : `${n} conflicts`);

/** 工具栏右侧：`2 changes. 1 conflict.` */
export function countText(changes: number, conflicts: number): string {
  return tr(`${changesEn(changes, 'No changes')}. ${conflictsEn(conflicts, 'No conflicts')}.`, `${changes ? `${changes} 处变更` : '没有变更'}，${conflicts ? `${conflicts} 处冲突` : '没有冲突'}`);
}

/** 应用时仍有未处理的变更。 */
export function unprocessedText(changes: number, conflicts: number): string {
  const c = changes === 1 ? 'one change' : `${changes} changes`;
  const x = conflicts === 1 ? 'one conflict' : `${conflicts} conflicts`;
  const single = changes + conflicts === 1 || (changes === 1 && conflicts > 0);
  const en = `There ${single ? 'is' : 'are'} ${[changes && c, conflicts && x].filter(Boolean).join(' and ')} left unprocessed.\nSave changes and mark the conflict resolved anyway?`;
  const zh = `仍有${[changes && ` ${changes} 处变更`, conflicts && ` ${conflicts} 处冲突`].filter(Boolean).join('和')}未处理。\n仍要保存更改并将冲突标记为已解决吗？`;
  return tr(en, zh);
}

export type Discard = 'left' | 'right' | 'cancel';

/** 放弃结果区改动前的确认。 */
export function discardText(kind: Discard): { title: string; message: string; ok: string } {
  const title = { left: tr('Accept Left', '接受左侧'), right: tr('Accept Right', '接受右侧'), cancel: tr('Cancel Merge', '取消合并') }[kind];
  return {
    title,
    message: tr(`There are unsaved changes in the result file. Discard changes and ${title.toLowerCase()} anyway?`, `结果文件中有未保存的更改。仍要放弃更改并${title}吗？`),
    ok: tr(`Discard Changes and ${title}`, `放弃更改并${title}`),
  };
}
