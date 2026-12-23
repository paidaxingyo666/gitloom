/** 设置页的声明式描述：界面、搜索、修改标记都从同一份描述生成。 */
import type { ComponentType } from 'react';
import type { Settings } from '@/api/contract';
import type { FieldPath } from './draft';

interface Common {
  label: string;
  comment?: string;
  /** 从属于上一项，缩进显示。 */
  indent?: boolean;
  enabled?: (s: Settings) => boolean;
}

export interface Option {
  value: string;
  label: string;
}

export type Field =
  | (Common & { kind: 'check'; path: FieldPath })
  /** 复选框 + 内嵌数字，label 中用 {0} 标出数字位置。 */
  | (Common & { kind: 'checkNumber'; path: FieldPath; number: FieldPath; min: number; max: number })
  | (Common & { kind: 'number'; path: FieldPath; min: number; max: number; suffix?: string })
  | (Common & { kind: 'select'; path: FieldPath; options: Option[] })
  | (Common & { kind: 'radio'; path: FieldPath; options: Option[] })
  | (Common & { kind: 'text'; path: FieldPath; placeholder?: string; mono?: boolean })
  /** keywords 供搜索命中；paths 供修改标记。 */
  | (Common & { kind: 'custom'; component: ComponentType; paths?: FieldPath[]; keywords?: string[] });

export interface Group {
  title?: string;
  fields: Field[];
}

export interface Page {
  id: string;
  title: string;
  /** 面包屑中的上级。 */
  parent?: string;
  /** Find Action 中显示的位置。 */
  path?: string;
  groups?: Group[];
  /** 占满整页的自定义内容。 */
  component?: ComponentType;
  /** 自定义页面涉及的字段，供修改标记与重置。 */
  paths?: FieldPath[];
  keywords?: string[];
}

export const pathsOf = (p: Page): string[] =>
  p.paths ?? (p.groups ?? []).flatMap((g) => g.fields.flatMap((f) => (f.kind === 'custom' ? (f.paths ?? []) : f.kind === 'checkNumber' ? [f.path, f.number] : [f.path])));

/** 全部词都出现在某个选项（或页标题）里才算命中。 */
export function matches(text: string, query: string): boolean {
  const t = text.toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((w) => t.includes(w));
}

export const fieldText = (f: Field): string =>
  [f.label, f.comment, ...('options' in f ? f.options.map((o) => o.label) : []), ...(f.kind === 'custom' ? (f.keywords ?? []) : [])].filter(Boolean).join(' ');

export function pageMatches(p: Page, query: string): boolean {
  if (!query.trim()) return true;
  return matches([p.title, ...(p.keywords ?? [])].join(' '), query) || (p.groups ?? []).some((g) => g.fields.some((f) => matches(`${g.title ?? ''} ${fieldText(f)}`, query)));
}
