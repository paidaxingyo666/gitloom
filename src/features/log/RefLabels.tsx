/** 引用标签：标签形图标叠放 + 名称。用于提交表与提交详情。 */
import { memo, useMemo } from 'react';
import type { RefKind, RefLabel } from '@/api/contract';
import { tr } from '@/i18n';
import { useSettings } from '@/state/settings';
import { useRepo } from '@/state/project';
import { cx, Icon, tip } from '@/ui';
import { GAP, GAP_COMPACT, groupRefs, iconWidth, layoutRefs, PAD } from './refs';

const TAG =
  'M13.4495 7.5001L7.01028 13.9394C6.81502 14.1347 6.49843 14.1347 6.30317 13.9394L2.06053 9.69679C1.86527 9.50152 1.86527 9.18494 2.06053 8.98968L8.49978 2.55035C8.61106 2.43907 8.76824 2.38667 8.92404 2.40893L12.6363 2.93926C12.8563 2.97069 13.0292 3.14354 13.0606 3.36352L13.5909 7.07584C13.6132 7.23163 13.5608 7.38882 13.4495 7.5001Z';
const refColor = (k: RefKind) => `var(--ref-${k})`;

/** 叠放的标签图标；最右一枚对应首个引用，只有它带圆点。 */
export function RefIcon({ kinds, size }: { kinds: RefKind[]; size: number }) {
  const n = kinds.length;
  const step = (2 * size) / 6.25;
  const reversed = [...kinds].reverse();
  return (
    <svg className="log-ref-icon" width={iconWidth(n, size)} height={size} aria-hidden>
      {reversed.map((k, i) => (
        <g key={i} transform={`translate(${i * step} 0) scale(${size / 16})`}>
          {i > 0 && <path d={TAG} transform="translate(-1.4 0)" style={{ fill: 'var(--row-bg)' }} />}
          <path d={TAG} style={{ fill: 'var(--row-bg)', stroke: refColor(k) }} strokeWidth={1} strokeLinecap="round" strokeLinejoin="round" />
          {i === n - 1 && <circle cx={10.5} cy={5.5} r={1} style={{ fill: refColor(k) }} />}
        </g>
      ))}
    </svg>
  );
}

let context: CanvasRenderingContext2D | null | undefined;
let family = '';
const widths = new Map<string, number>();
/** 用画布量文字宽度；结果按字号缓存。 */
export function textWidth(text: string, size: number, weight = 400): number {
  const key = `${size}|${weight}|${text}`;
  let w = widths.get(key);
  if (w !== undefined) return w;
  if (context === undefined) context = document.createElement('canvas').getContext?.('2d') ?? null;
  if (!context) return text.length * size * 0.6;
  family ||= getComputedStyle(document.documentElement).getPropertyValue('--font-ui').trim() || 'sans-serif';
  context.font = `${weight} ${size}px ${family}`;
  w = context.measureText(text).width;
  if (widths.size > 20_000) widths.clear();
  widths.set(key, w);
  return w;
}

const KIND_TITLE = (): [RefKind, string][] => [
  ['head', 'HEAD'], ['local', tr('Local', '本地')], ['remote', tr('Remote', '远程')], ['tag', tr('Tags', '标记')], ['other', tr('Other', '其他')],
];
const TOOLTIP_LIMIT = 10;

/** 该提交的全部引用，按类型分段。 */
export function RefsTooltip({ refs, detached }: { refs: readonly RefLabel[]; detached: boolean }) {
  return (
    <div className="log-ref-tip">
      {detached && <div className="log-ref-tip-warn">{tr('New commits may be lost because the current commit is not on any branch. Check out a branch to avoid that.', '当前提交不在任何分支上，新的提交可能会丢失。检出一个分支即可避免。')}</div>}
      {KIND_TITLE().map(([kind, title]) => {
        const list = refs.filter((r) => r.kind === kind);
        if (!list.length) return null;
        return (
          <div key={kind} className="log-ref-tip-row">
            <RefIcon kinds={[kind]} size={12} />
            <div>
              {kind !== 'head' && <span className="secondary">{title}: </span>}
              {list.slice(0, TOOLTIP_LIMIT).map((r) => r.name).join(', ')}
              {list.length > TOOLTIP_LIMIT && tr(` … ${list.length - TOOLTIP_LIMIT} more in details pane`, ` … 另有 ${list.length - TOOLTIP_LIMIT} 个，见详情面板`)}
            </div>
          </div>
        );
      })}
    </div>
  );
}

interface Props {
  refs: readonly RefLabel[];
  root: string;
  /** 提交列宽、图宽、标题文字宽。 */
  column: number;
  graph: number;
  text: number;
  left: boolean;
}

export const RefLabels = memo(function RefLabels({ refs, root, column, graph, text, left }: Props) {
  const repo = useRepo(root);
  const compact = useSettings((s) => s.log.compactReferences);
  const tagNames = useSettings((s) => s.log.showRefNames);
  const size = useSettings((s) => s.appearance.uiFontSize) - 1;
  const layout = useMemo(
    () => layoutRefs(groupRefs(refs, repo, compact, tagNames), { compact, free: column - graph - text, column, graph, size: size + 2, measure: (s) => textWidth(s, size) }),
    [refs, repo, compact, tagNames, column, graph, text, size],
  );
  const detached = layout.groups.some((g) => g.detached);
  return (
    <span className={cx('log-refs', left && 'log-refs-left')} style={{ padding: `0 ${PAD}px`, gap: compact ? GAP_COMPACT : GAP }} {...tip(<RefsTooltip refs={refs} detached={detached} />, { placement: 'bottom-start' })}>
      {layout.groups.map((g, i) => (
        <span key={i} className={cx('log-ref', g.detached && 'log-ref-detached')}>
          {g.detached ? <Icon name="statusWarning" size={size + 2} /> : <RefIcon kinds={g.icons} size={size + 2} />}
          {g.text && <span>{g.text}</span>}
        </span>
      ))}
    </span>
  );
});
