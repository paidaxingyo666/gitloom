import { useState } from 'react';
import { tr } from '@/i18n';
import { TextField } from '@/ui';
import { setError } from './draft';

interface Props {
  id: string;
  value: number;
  onChange: (v: number) => void;
  min: number;
  max: number;
  disabled?: boolean;
  label?: string;
}

/** 数字输入：允许中间状态，非法时标红并阻止应用；上下键微调。 */
export function NumberField({ id, value, onChange, min, max, disabled, label }: Props) {
  const [text, setText] = useState(String(value));
  const [seen, setSeen] = useState(value);
  if (seen !== value) {
    setSeen(value);
    if (Number(text) !== value) setText(String(value));
  }
  const check = (t: string) => (/^\d+$/.test(t.trim()) && Number(t) >= min && Number(t) <= max ? null : tr(`Enter a number from ${min} to ${max}`, `请输入 ${min} 到 ${max} 之间的数字`));
  const change = (t: string) => {
    setText(t);
    const err = check(t);
    setError(id, err);
    if (!err) onChange(Number(t));
  };
  return (
    <TextField
      value={text}
      onChange={change}
      disabled={disabled}
      error={disabled ? undefined : check(text)}
      width={64}
      inputMode="numeric"
      aria-label={label}
      onKeyDown={(e) => {
        const d = e.key === 'ArrowUp' ? 1 : e.key === 'ArrowDown' ? -1 : 0;
        if (!d) return;
        e.preventDefault();
        change(String(Math.max(min, Math.min(max, (Number(text) || min) + d))));
      }}
    />
  );
}
