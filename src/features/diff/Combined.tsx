/** All-in-One 差异：每个文件一块，纵向排成一列；只载入可视区附近的块。 */
import { type Ref, memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { tr } from '@/i18n';
import type { DiffFile } from '@/services';
import { FileIcon, IconButton, cx } from '@/ui';
import type { Dir } from './controller';
import { docKey } from './doc';
import { FileDiff, type FileDiffProps, type FileInfo } from './FileDiff';
import { canGoNext, canGoPrev, goNext, goPrev } from './model';
import type { ViewerApi } from './viewer';

export interface CombinedApi {
  api(): ViewerApi | null;
  canStep(dir: Dir): boolean;
  step(dir: Dir): void;
  goToFile(index: number): void;
  toggle(): void;
  collapseAll(): void;
}

type Shared = Pick<FileDiffProps, 'view' | 'locked' | 'unlock' | 'annotate' | 'onCaret' | 'onMenu'>;

interface Props extends Shared {
  files: readonly DiffFile[];
  index: number;
  threeMode?: FileDiffProps['threeMode'];
  onIndex(i: number): void;
  onInfo(i: FileInfo | null): void;
  /** 视口顶部的文件变化，用于工具栏中的版本标题。 */
  onTop(i: number): void;
  onEditSource(): void;
  ref: Ref<CombinedApi>;
}

/** 视口与当前块前后各多载入几块。 */
const AROUND = 3;
const MAX_LOADED = 20;
const SCROLL_DELAY = 100;
const ESTIMATED_HEIGHT = 240;

export function CombinedDiff(p: Props) {
  const { files, index } = p;
  const keys = useMemo(() => files.map(docKey), [files]);
  const box = useRef<HTMLDivElement>(null);
  const [loaded, setLoaded] = useState<ReadonlySet<string>>(new Set());
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const apis = useRef(new Map<string, { current: ViewerApi | null }>());
  const infos = useRef(new Map<string, FileInfo>());
  const heights = useRef(new Map<string, number>());
  const goal = useRef<{ key: string; to: 'first' | 'last' | 'top' | 'bottom' } | null>(null);
  const live = useRef({ ...p, keys, collapsed });
  live.current = { ...p, keys, collapsed };

  const apiOf = (key: string) => {
    let r = apis.current.get(key);
    if (!r) {
      let api: ViewerApi | null = null;
      r = {
        get current() {
          return api;
        },
        // 查看器的编辑器可能比差异结果更晚就绪，每次更新句柄都再试一次等待中的跳转。
        set current(v) {
          api = v;
          if (v && goal.current?.key === key) queueMicrotask(() => arrive(key));
        },
      };
      apis.current.set(key, r);
    }
    return r;
  };
  const sections = () => box.current!.children as HTMLCollectionOf<HTMLElement>;

  // ── 载入与卸载 ──
  const update = useCallback(() => {
    const el = box.current;
    if (!el) return;
    const { keys, index, onTop } = live.current;
    const list = el.children as HTMLCollectionOf<HTMLElement>;
    const top = el.scrollTop;
    const bottom = top + el.clientHeight;
    // 按纵向位置二分出首个可见块。
    let lo = 0;
    let hi = list.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].offsetTop + list[mid].offsetHeight <= top) lo = mid + 1;
      else hi = mid;
    }
    let last = lo;
    while (last + 1 < list.length && list[last + 1].offsetTop < bottom) last++;
    onTop(lo);
    const need = new Set<string>();
    const add = (from: number, to: number) => {
      for (let i = Math.max(0, from); i <= Math.min(keys.length - 1, to); i++) need.add(keys[i]);
    };
    add(lo - AROUND, last + AROUND);
    add(index - AROUND, index + AROUND);
    setLoaded((old) => {
      if (old.size <= MAX_LOADED) for (const k of old) need.add(k);
      return need.size === old.size && [...need].every((k) => old.has(k)) ? old : need;
    });
  }, []);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const later = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(update, SCROLL_DELAY);
  }, [update]);
  useEffect(() => () => clearTimeout(timer.current), []);
  useLayoutEffect(update, [keys, index, collapsed]);

  // 视口上方的块高度变化时补偿滚动位置；WebKit 没有内建的滚动锚定。
  const observer = useMemo(
    () =>
      new ResizeObserver((entries) => {
        const el = box.current;
        if (!el) return;
        const top = el.scrollTop;
        let shift = 0;
        const list = entries.map((e) => e.target as HTMLElement).filter((t) => t.isConnected).sort((a, b) => a.offsetTop - b.offsetTop);
        for (const t of list) {
          const key = t.dataset.key!;
          const now = t.offsetHeight;
          const old = heights.current.get(key);
          heights.current.set(key, now);
          if (old !== undefined && t.offsetTop - shift + old <= top) shift += now - old;
        }
        if (shift) el.scrollTop = top + shift;
        later();
      }),
    [later],
  );
  useEffect(() => () => observer.disconnect(), [observer]);

  // ── 选择与导航 ──
  const own = useRef(index);
  const select = useCallback((i: number) => {
    if (i === live.current.index) return;
    own.current = i;
    live.current.onIndex(i);
    live.current.onInfo(infos.current.get(live.current.keys[i]) ?? null);
  }, []);
  const reveal = (i: number) => {
    const s = sections()[i];
    if (s && box.current) box.current.scrollTop = s.offsetTop - parseFloat(getComputedStyle(box.current).paddingTop);
  };
  /** 块载入完成后执行等待中的跳转。 */
  const arrive = (key: string) => {
    const g = goal.current;
    const api = apis.current.get(key)?.current;
    const info = infos.current.get(key);
    if (!g || g.key !== key || !info || info.busy) return;
    if (info.kind === 'none' || info.kind === 'error') {
      goal.current = null;
      sections()[live.current.keys.indexOf(key)]?.querySelector<HTMLElement>('.diff-block-head')?.focus({ preventScroll: true });
      return;
    }
    if (!api || (info.kind !== 'binary' && !api.editor())) return;
    goal.current = null;
    if (g.to === 'first') api.goTo(0, false);
    else if (g.to === 'last') api.goTo(-1, false);
    else {
      const h = api.editor();
      if (h) {
        const line = g.to === 'top' ? 0 : h.view.state.doc.lines - 1;
        h.setCursor(line);
        h.scrollToLine(line, { align: 'center' });
      }
    }
    api.focus();
  };
  const enter = (i: number, to: NonNullable<typeof goal.current>['to'], scroll: boolean) => {
    const key = live.current.keys[i];
    if (!key) return false;
    select(i);
    if (scroll) reveal(i);
    if (live.current.collapsed.has(key)) {
      sections()[i]?.querySelector<HTMLElement>('.diff-block-head')?.focus();
      return true;
    }
    goal.current = { key, to };
    setLoaded((s) => (s.has(key) ? s : new Set(s).add(key)));
    arrive(key);
    return true;
  };
  useEffect(() => {
    if (own.current === index) return;
    own.current = index;
    reveal(index);
    live.current.onInfo(infos.current.get(keys[index]) ?? null);
  }, [index]);
  useEffect(() => {
    if (index) reveal(index);
  }, []);

  const inBlock = (dir: Dir): number | null => {
    const { keys, index, collapsed } = live.current;
    const pos = !collapsed.has(keys[index]) && apis.current.get(keys[index])?.current?.position();
    if (!pos) return null;
    if (dir > 0) return canGoNext(pos.ranges, pos.line, pos.lastLine) ? goNext(pos.ranges, pos.line) : null;
    return canGoPrev(pos.ranges, pos.line) ? goPrev(pos.ranges, pos.line) : null;
  };
  const toggle = useCallback((i: number) => {
    const key = live.current.keys[i];
    const s = sections()[i];
    const folding = !live.current.collapsed.has(key);
    // 折叠时头部若已粘在顶部，保持它留在视口内。
    if (folding && s && box.current && s.offsetTop < box.current.scrollTop) box.current.scrollTop = s.offsetTop;
    setCollapsed((old) => {
      const next = new Set(old);
      if (!next.delete(key)) next.add(key);
      return next;
    });
    if (folding) s?.querySelector<HTMLElement>('.diff-block-head')?.focus({ preventScroll: true });
  }, []);
  useImperativeHandle(p.ref, () => ({
    api: () => apis.current.get(live.current.keys[live.current.index])?.current ?? null,
    canStep: (dir) => inBlock(dir) !== null || !!live.current.keys[live.current.index + dir],
    step(dir) {
      const { keys, index, collapsed } = live.current;
      const i = inBlock(dir);
      // 当前块还没算出差异：记下跳转，算好后停在它的第一处（或最后一处）。
      if (i === null && !collapsed.has(keys[index]) && (infos.current.get(keys[index])?.busy ?? true)) goal.current = { key: keys[index], to: dir > 0 ? 'first' : 'last' };
      else if (i !== null) apis.current.get(live.current.keys[live.current.index])!.current!.goTo(i);
      else enter(live.current.index + dir, dir > 0 ? 'first' : 'last', true);
    },
    goToFile: (i) => void enter(i, 'first', true),
    toggle: () => toggle(live.current.index),
    collapseAll: () => setCollapsed(new Set(live.current.keys)),
  }));

  const onInfo = useCallback((i: number, key: string, info: FileInfo | null) => {
    if (info) infos.current.set(key, info);
    else infos.current.delete(key);
    if (i === live.current.index) live.current.onInfo(info);
    queueMicrotask(() => arrive(key));
  }, []);
  const onLeave = useCallback((i: number, dir: Dir) => enter(i + dir, dir > 0 ? 'top' : 'bottom', false), []);
  const editSource = useCallback((i: number) => {
    select(i);
    // 选中的块变化后再取光标位置。
    setTimeout(() => live.current.onEditSource());
  }, []);

  const { view, locked, unlock, annotate, onCaret, onMenu, threeMode } = p;
  const shared = useMemo(() => ({ view, locked, unlock, threeMode, onCaret, onMenu }), [view, locked, threeMode, onCaret]);
  return (
    <div className="diff-combined" ref={box} onScroll={later}>
      {files.map((f, i) => (
        <Block
          key={keys[i]} id={keys[i]} file={f} i={i} current={i === index} open={!collapsed.has(keys[i])} load={loaded.has(keys[i])}
          height={heights.current.get(keys[i])} api={apiOf(keys[i])} observer={observer} shared={shared} annotate={i === index ? annotate : undefined}
          onInfo={onInfo} onSelect={select} onToggle={toggle} onLeave={onLeave} onEditSource={editSource}
        />
      ))}
    </div>
  );
}

interface BlockProps {
  id: string;
  file: DiffFile;
  i: number;
  current: boolean;
  open: boolean;
  load: boolean;
  /** 上次测得的整块高度，卸载后用同高占位。 */
  height?: number;
  api: { current: ViewerApi | null };
  observer: ResizeObserver;
  shared: Omit<Shared, 'annotate'>;
  annotate?: Shared['annotate'];
  onInfo(i: number, key: string, info: FileInfo | null): void;
  onSelect(i: number): void;
  onToggle(i: number): void;
  onLeave(i: number, dir: Dir): boolean;
  onEditSource(i: number): void;
}

const HEAD = 34;

const Block = memo(function Block({ id, file, i, current, open, load, height, api, observer, shared, annotate, onInfo, onSelect, onToggle, onLeave, onEditSource }: BlockProps) {
  const el = useRef<HTMLElement>(null);
  useEffect(() => {
    const e = el.current!;
    observer.observe(e);
    return () => observer.unobserve(e);
  }, [observer]);
  const info = useCallback((x: FileInfo | null) => onInfo(i, id, x), [i, id]);
  const leave = useCallback((dir: Dir) => onLeave(i, dir), [i]);
  const at = file.path.lastIndexOf('/');
  return (
    <section ref={el} className={cx('diff-block', current && 'diff-block--current')} data-key={id} aria-label={file.path} onFocusCapture={() => onSelect(i)} onPointerDownCapture={() => onSelect(i)}>
      <div
        className={cx('diff-block-head', !open && 'diff-block-head--closed')} role="button" tabIndex={0} aria-expanded={open}
        onPointerDown={(e) => {
          // 上方的块载入完成时标题会瞬间移位；捕获指针，松开时仍算点在标题上。
          if (e.button === 0 && !(e.target as Element).closest('button')) e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onClick={() => onToggle(i)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
          e.preventDefault();
          onToggle(i);
        }}
      >
        <FileIcon path={file.path} />
        <span className="diff-block-name">{file.path.slice(at + 1)}</span>
        {at > 0 && <span className="secondary ellipsis">{file.path.slice(0, at)}</span>}
        <span className="diff-block-space" />
        {file.status !== 'deleted' && (
          <span onClick={(e) => e.stopPropagation()}>
            <IconButton icon="edit" text={tr('Edit Source', '编辑源文件')} size="small" onClick={() => onEditSource(i)} />
          </span>
        )}
      </div>
      {open && (
        <div className="diff-block-body" style={load ? undefined : { height: Math.max(60, (height ?? ESTIMATED_HEIGHT) - HEAD) }}>
          {load && <FileDiff {...shared} file={file} embedded start="first" annotate={annotate} onInfo={info} onLeave={leave} api={api} />}
        </div>
      )}
    </section>
  );
});
