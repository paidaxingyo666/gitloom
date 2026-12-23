/** 编辑器上方的标题：版本名、只读锁、编码与换行符差异。 */
import type { ContentPayload, EolKind } from '@/api/contract';
import { tr } from '@/i18n';
import type { DiffSide } from '@/services';
import { useRepo } from '@/state/project';
import { Checkbox, Icon, cx, tip } from '@/ui';
import type { DocState } from './doc';
import { type LocalContext, setAll, totalState } from './lst';
import type { Side } from './model';

const EOL: Partial<Record<EolKind, { text: string; cls: string }>> = {
  crlf: { text: 'CRLF', cls: 'diff-tag-crlf' },
  lf: { text: 'LF', cls: 'diff-tag-lf' },
  cr: { text: 'CR', cls: 'diff-tag-cr' },
  mixed: { text: 'Mixed', cls: '' },
};

const charset = (p: ContentPayload) => (p.bom ? `${p.encoding} BOM` : p.encoding);
export const sameCharset = (a: ContentPayload, b: ContentPayload) => a.encoding.toLowerCase() === b.encoding.toLowerCase() && a.bom === b.bom;
/** 没有换行的内容不参与比较。 */
export const sameEol = (a: ContentPayload, b: ContentPayload) => a.eol === b.eol || a.eol === 'none' || b.eol === 'none';

/** 实际显示的标题。 */
export function useSideTitle(side: DiffSide | undefined): string {
  const root = side?.followHead && side.ref.kind === 'revision' ? side.ref.root : null;
  const head = useRepo(root)?.head;
  return head ? head.slice(0, 8) : (side?.title ?? '');
}

/** 标题文字；修订一侧是短哈希，可悬停看完整值。 */
export function SideTitle({ side, title, state, readOnly, local }: { side: Side; title: DiffSide; state: DocState; readOnly: boolean; local?: LocalContext | null }) {
  const text = useSideTitle(title);
  const own = state[side]?.payload;
  const peer = state[side === 'left' ? 'right' : 'left']?.payload;
  if (!own?.exists && title.ref.kind === 'empty') return <div className="diff-title" />;
  const comparable = own && peer && own.exists && peer.exists && !own.binary && !peer.binary;
  const eol = comparable && !sameEol(own, peer) ? EOL[own.eol] : undefined;
  const enc = comparable && !sameCharset(own, peer) ? charset(own) : undefined;
  const total = local ? totalState(local) : null;
  return (
    <div className="diff-title" data-side={side}>
      {total && (
        <span className="diff-title-check" {...tip(tr('Include into commit', '包含到提交'))}>
          <Checkbox checked={total === 'mixed' ? 'mixed' : total === 'on'} onChange={() => setAll(local!, total !== 'on')} />
        </span>
      )}
      {readOnly && <Icon name="diffLock" className="diff-title-lock" />}
      <span className="ellipsis" {...tip(title.ref.kind === 'revision' ? (title.ref.rev === 'HEAD' ? text : title.ref.rev) : text, { onlyIfTruncated: title.ref.kind !== 'revision' })}>
        {text}
      </span>
      {(enc || eol) && (
        <span className="diff-title-tags">
          {enc && <span className={cx('diff-tag', /^utf-?8/i.test(enc) ? 'diff-tag-utf8' : /8859-1/.test(enc) ? 'diff-tag-latin' : '')}>{enc}</span>}
          {eol && <span className={cx('diff-tag', eol.cls)}>{eol.text}</span>}
        </span>
      )}
    </div>
  );
}
