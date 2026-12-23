/**
 * 自绘竖直滚动条与差异概览条。
 * 原生滚动条不能放到左侧（镜像布局）、不能叠加标记，拖动时还会比分隔条快一帧，因此隐藏原生竖条。
 */
import { type Extension, StateEffect, StateField } from '@codemirror/state';
import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { isMac } from '@/platform';
import { useThemeKind } from '@/ui/Icon';
import { colorOf } from './colors';
import { onGeometry } from './events';
import { clamp, lineAt, lineStart } from './lines';
import { type TrackedRange, mapTracked, trackRange, trackedY } from './marks';
import type { StripeMark } from './types';

type Tracked = TrackedRange & { mark: StripeMark };

/** 不同来源（差异、查找、行状态）的标记互不覆盖。 */
export const setStripes = StateEffect.define<{ source: string; marks: readonly StripeMark[] }>();

const stripeField = StateField.define<ReadonlyMap<string, readonly Tracked[]>>({
  create: () => new Map(),
  update(v, tr) {
    let next = v;
    if (tr.docChanged && v.size) next = new Map([...v].map(([k, l]) => [k, l.map((t) => mapTracked(t, tr.changes))]));
    for (const e of tr.effects)
      if (e.is(setStripes)) {
        const m = new Map(next);
        if (e.value.marks.length) m.set(e.value.source, e.value.marks.map((mark) => ({ mark, ...trackRange(tr.newDoc, mark.range) })));
        else m.delete(e.value.source);
        next = m;
      }
    return next;
  },
});

export const TRACK_WIDTH = 14;
const MIN_THUMB = 24;

class ScrollTrack {
  dom = document.createElement('div');
  canvas = document.createElement('canvas');
  thumb = document.createElement('div');
  offTheme: () => void;
  offGeometry: () => void;
  ro: ResizeObserver;
  /** 已绘制的标记，用于命中测试。 */
  hits: { y1: number; y2: number; t: Tracked }[] = [];
  fade: ReturnType<typeof setTimeout> | undefined;
  frame = 0;
  height = 0;

  constructor(readonly view: EditorView) {
    this.dom.className = isMac ? 'ged-track ged-track--overlay' : 'ged-track';
    this.dom.setAttribute('aria-hidden', 'true');
    this.thumb.className = 'ged-thumb';
    this.dom.append(this.canvas, this.thumb);
    view.dom.append(this.dom);
    this.dom.addEventListener('mousedown', this.onDown);
    this.dom.addEventListener('mousemove', this.onMove);
    this.dom.addEventListener('wheel', this.onWheel, { passive: false });
    this.offGeometry = onGeometry(view, (e) => (e === 'scroll' ? this.onScroll() : this.schedule()));
    this.offTheme = useThemeKind.subscribe(() => this.schedule());
    this.ro = new ResizeObserver(() => this.schedule());
    this.ro.observe(view.scrollDOM);
    this.schedule();
  }

  onScroll = () => {
    this.placeThumb();
    if (!isMac) return;
    this.dom.classList.add('ged-track--scrolling');
    clearTimeout(this.fade);
    this.fade = setTimeout(() => this.dom.classList.remove('ged-track--scrolling'), 900);
  };

  onWheel = (e: WheelEvent) => {
    e.preventDefault();
    this.view.scrollDOM.scrollTop += e.deltaMode === 1 ? e.deltaY * 20 : e.deltaY;
  };

  metrics() {
    const s = this.view.scrollDOM;
    const view = s.clientHeight;
    const total = Math.max(s.scrollHeight, view);
    const thumb = Math.max(MIN_THUMB, (view / total) * this.height);
    return { view, total, thumb, room: this.height - thumb };
  }

  placeThumb() {
    const { view, total, thumb, room } = this.metrics();
    const show = total > view + 1 && room > 0;
    this.thumb.style.display = show ? '' : 'none';
    if (!show) return;
    this.thumb.style.height = `${thumb}px`;
    this.thumb.style.transform = `translateY(${(this.view.scrollDOM.scrollTop / (total - view)) * room}px)`;
  }

  schedule = () => {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.draw();
    });
  };

  draw() {
    const { view } = this;
    const s = view.scrollDOM;
    this.height = s.clientHeight;
    this.dom.style.top = `${s.offsetTop}px`;
    this.dom.style.height = `${this.height}px`;
    this.placeThumb();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(TRACK_WIDTH * dpr);
    const h = Math.round(this.height * dpr);
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    const g = this.canvas.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, TRACK_WIDTH, this.height);
    this.hits = [];
    const { total } = this.metrics();
    const k = this.height / total;
    for (const list of view.state.field(stripeField).values()) {
      let lastEnd = -1;
      let lastType = '';
      for (const t of list) {
        const { top, bottom } = trackedY(view, t);
        const y1 = Math.floor(top * k);
        const y2 = Math.max(y1 + 3, Math.round(bottom * k));
        this.hits.push({ y1, y2, t });
        // 大量标记挤在同一像素时只画一次。
        if (y2 <= lastEnd && t.mark.type === lastType) continue;
        g.fillStyle = colorOf(view.dom, `stripe-${t.mark.type}`);
        g.fillRect(TRACK_WIDTH - 9, y1, 6, y2 - y1);
        lastEnd = y2;
        lastType = t.mark.type;
      }
    }
  }

  hit(y: number) {
    let best: Tracked | null = null;
    let dist = 4;
    for (const h of this.hits) {
      const d = y < h.y1 ? h.y1 - y : y > h.y2 ? y - h.y2 : 0;
      if (d < dist) [best, dist] = [h.t, d];
    }
    return best;
  }

  onMove = (e: MouseEvent) => {
    const t = e.target === this.thumb ? null : this.hit(e.clientY - this.dom.getBoundingClientRect().top);
    this.dom.style.cursor = t ? 'pointer' : '';
    this.dom.title = t?.mark.title ?? '';
  };

  onDown = (e: MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const s = this.view.scrollDOM;
    const y0 = e.clientY - this.dom.getBoundingClientRect().top;
    if (e.target !== this.thumb) {
      const t = this.hit(y0);
      if (t) {
        const doc = this.view.state.doc;
        const pos = t.atEnd ? doc.length : lineStart(doc, lineAt(doc, t.from));
        this.view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'center' }) });
        this.view.focus();
        return;
      }
      const { view, total } = this.metrics();
      s.scrollTop = (y0 / this.height) * total - view / 2;
    }
    const startY = e.clientY;
    const startTop = s.scrollTop;
    this.dom.classList.add('ged-track--drag');
    const move = (ev: MouseEvent) => {
      const { view, total, room } = this.metrics();
      if (room > 0) s.scrollTop = clamp(startTop + ((ev.clientY - startY) / room) * (total - view), 0, total - view);
    };
    const up = () => {
      this.dom.classList.remove('ged-track--drag');
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };

  update(u: ViewUpdate) {
    if (u.startState.field(stripeField) !== u.state.field(stripeField)) this.schedule();
  }

  destroy() {
    cancelAnimationFrame(this.frame);
    clearTimeout(this.fade);
    this.offTheme();
    this.ro.disconnect();
    this.offGeometry();
    this.dom.remove();
  }
}

export const scrollTrack: Extension = [stripeField, ViewPlugin.fromClass(ScrollTrack), EditorView.editorAttributes.of({ class: 'ged-has-track' })];
/** 不显示滚动条时仍需保留字段，以便 effect 有处可存。 */
export const stripeState: Extension = stripeField;
