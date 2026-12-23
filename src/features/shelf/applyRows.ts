/** 应用补丁对话框的数据：每个补丁文件的映射、目标与预检状态。 */
import type { FileId, ParsedPatchFile, Root, ShelvedChange } from '@/api/contract';
import { mappingOf, maxStrip, patchPath, resolveAbs, sameMapping, targetOf, type Mapping } from './logic';

export interface Row {
  file: ParsedPatchFile;
  mapping: Mapping;
  /** 自动匹配的结果，用于标出用户改过的位置。 */
  initial: Mapping;
  /** 用户为该文件单独指定的基准文件（文件名与补丁中不同）。 */
  pinned?: FileId;
  target: FileId | null;
  state: ParsedPatchFile['applicable'];
  /** 来自搁置时对应的条目。 */
  shelved?: ShelvedChange;
}

export interface Env {
  roots: readonly Root[];
  win: boolean;
  /** 找不到基准的文件暂时落在这里。 */
  fallback: string;
}

export const isValid = (r: Row) => !!r.target && r.state !== 'missingBase';
export const isMoved = (r: Row) => !!r.pinned || !sameMapping(r.mapping, r.initial);

export function toRow(file: ParsedPatchFile, env: Env): Row {
  const found = mappingOf(file);
  const mapping = found.base === null ? { base: env.fallback, strip: 0 } : found;
  return { file, mapping, initial: mapping, target: file.target ?? targetOf(file, mapping, env.roots, env.win), state: file.applicable };
}

/** 搁置的文件位置是已知的，不按同名文件猜测。base 为导出补丁时用的基准目录。 */
export function toShelfRow(file: ParsedPatchFile, base: string, byPath: ReadonlyMap<string, ShelvedChange>): Row {
  const shelved = byPath.get(resolveAbs(base, patchPath(file)));
  const mapping = { base, strip: 0 };
  return { file, mapping, initial: mapping, target: shelved ? { root: shelved.root, path: shelved.oldPath ?? shelved.path } : null, state: file.applicable, shelved };
}

export type StripOp = 'up' | 'down' | 'all' | 'reset';
export function stripped(r: Row, op: StripOp): number {
  const max = maxStrip(r.file);
  const s = r.mapping.strip;
  return op === 'up' ? Math.min(max, s + 1) : op === 'down' ? Math.max(0, s - 1) : op === 'all' ? max : 0;
}

export function remap(r: Row, mapping: Mapping, env: Env): Row {
  return { ...r, pinned: undefined, mapping, target: targetOf(r.file, mapping, env.roots, env.win) };
}

const segs = (p: string) => p.split(/[\\/]/).filter(Boolean);

/** 用户为文件选定了现有的基准文件：由两者相同的尾部推出基准目录与剥离层数。 */
export function pin(r: Row, picked: FileId, env: Env): Row {
  const abs = resolveAbs(picked.root, picked.path);
  const a = segs(patchPath(r.file));
  const b = abs.split('/');
  let same = 0;
  while (same < a.length && same < b.length - 1 && a[a.length - 1 - same] === b[b.length - 1 - same]) same++;
  if (!same) return { ...r, pinned: picked, mapping: { base: b.slice(0, -1).join('/') || '/', strip: maxStrip(r.file) }, target: picked };
  return remap(r, { base: b.slice(0, b.length - same).join('/') || '/', strip: a.length - same }, env);
}

/** 应用后文件所在的位置，树上按它显示。重命名时与 target（现有文件）不同。 */
export function resultOf(r: Row, env: Env): FileId | null {
  if (!r.target || !r.file.newPath || !r.file.oldPath || r.file.newPath === r.file.oldPath) return r.target;
  return targetOf({ oldPath: r.file.newPath, newPath: null }, r.mapping, env.roots, env.win) ?? r.target;
}
