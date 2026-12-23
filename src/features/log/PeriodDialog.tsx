/** 日期过滤的“选择时间段”。 */
import { useState } from 'react';
import { tr } from '@/i18n';
import { openDialog } from '@/state/dialogs';
import type { DialogProps } from '@/state/dialogs';
import { Checkbox, Dialog } from '@/ui';

export interface Period {
  after?: number;
  before?: number;
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');
/** 日期输入框的值为本地日期 `YYYY-MM-DD`。 */
export const toInput = (ms: number) => {
  const d = new Date(ms);
  return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
/** 起始日取零点，截止日取当天最后一刻，使两端日期都包含在内。 */
export function fromInput(v: string, end: boolean): number | null {
  const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(v);
  if (!m) return null;
  const [y, mo, d] = m.slice(1).map(Number);
  return end ? new Date(y, mo - 1, d, 23, 59, 59, 999).getTime() : new Date(y, mo - 1, d).getTime();
}

function PeriodDialog({ initial, close }: { initial: Period } & DialogProps<Period>) {
  const [useAfter, setUseAfter] = useState(initial.after !== undefined);
  const [useBefore, setUseBefore] = useState(initial.before !== undefined);
  const [after, setAfter] = useState(toInput(initial.after ?? Date.now()));
  const [before, setBefore] = useState(toInput(initial.before ?? Date.now()));
  const a = useAfter ? fromInput(after, false) : undefined;
  const b = useBefore ? fromInput(before, true) : undefined;
  const error = a === null || b === null ? tr('Enter a valid date', '请输入有效日期') : a !== undefined && b !== undefined && a > b ? tr('"After" date is later than "Before" date', '“之后”的日期晚于“之前”的日期') : null;
  const ok = !error && (useAfter || useBefore);
  const row = (label: string, on: boolean, setOn: (v: boolean) => void, value: string, set: (v: string) => void) => (
    <div className="log-period-row">
      <Checkbox checked={on} onChange={setOn}>{label}</Checkbox>
      <input type="date" className="log-period-input" aria-label={label} disabled={!on} max="9999-12-31" value={value} onChange={(e) => set(e.currentTarget.value)} />
    </div>
  );
  return (
    <Dialog title={tr('Select Period', '选择时间段')} okDisabled={!ok} onOk={() => close({ after: a ?? undefined, before: b ?? undefined })} width={320}>
      {row(tr('After:', '之后：'), useAfter, setUseAfter, after, setAfter)}
      {row(tr('Before:', '之前：'), useBefore, setUseBefore, before, setBefore)}
      <div className="log-period-error" role="alert">{error}</div>
    </Dialog>
  );
}

export const choosePeriod = (initial: Period) => openDialog(PeriodDialog, { initial });
