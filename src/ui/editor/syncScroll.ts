/**
 * 多编辑器同步滚动。两侧为并排视图；三个编辑器为合并视图，中栏是左右两侧的中转。
 * 主侧滚动时在同一事件中同步写入从侧并派发 scroll，保证各侧与分隔条在同一帧更新。
 */
import type { EditorView } from '@codemirror/view';
import { isMac } from '@/platform';
import { flushScroll, onGeometry } from './events';
import { lineAtY, lineBottom, lineTop } from './lines';
import { lineHeightFacet } from './spacers';
import { type RangePair, type ScrollGeometry, anchorOffset, syncedScrollTop, targetOffsets } from './syncScrollMath';
import type { LineRange } from './types';

export interface SyncScrollOptions {
  /** 第 i 与第 i+1 个编辑器之间的差异，按位置有序。每次滚动时读取。 */
  pairs(i: number): readonly RangePair[];
  /** “同步滚动”开关，默认开。 */
  enabled?(): boolean;
  /** 对齐模式：各侧 y 直接相等。 */
  aligned?(): boolean;
}

const geometry = (view: EditorView): ScrollGeometry => ({
  lineCount: view.state.doc.lines,
  viewHeight: view.scrollDOM.clientHeight,
  lineTop: (l) => lineTop(view, l),
  lineAtY: (y) => lineAtY(view, y),
});

const JUMP_MS = 150;
const WHEEL_MS = 120;
const ease = (t: number) => 1 - (1 - t) ** 3;

export class SyncScroller {
  private settled: { top: number; left: number }[];
  private offs: (() => void)[] = [];
  private master = 0;
  private busy = 0;
  private frame = 0;
  private wheelGoal: { index: number; to: number } | null = null;

  constructor(
    readonly views: readonly EditorView[],
    readonly opts: SyncScrollOptions,
  ) {
    this.settled = views.map((v) => ({ top: v.scrollDOM.scrollTop, left: v.scrollDOM.scrollLeft }));
    views.forEach((v, i) => {
      this.offs.push(onGeometry(v, (e) => (e === 'scroll' ? this.onScroll(i) : this.onLayout())));
      this.offs.push(this.attachWheel(v.scrollDOM, i));
      const press = () => this.cancelAnimation();
      v.dom.addEventListener('mousedown', press, true);
      v.dom.addEventListener('keydown', press, true);
      this.offs.push(() => {
        v.dom.removeEventListener('mousedown', press, true);
        v.dom.removeEventListener('keydown', press, true);
      });
    });
  }

  private get enabled() {
    return (this.opts.enabled?.() ?? true) || (this.opts.aligned?.() ?? false);
  }

  private onScroll(i: number) {
    const { scrollTop: top, scrollLeft: left } = this.views[i].scrollDOM;
    const was = this.settled[i];
    const dy = Math.abs(top - was.top) >= 0.5;
    const dx = Math.abs(left - was.left) >= 0.5;
    if (!dx && !dy) return;
    this.settled[i] = { top, left };
    if (this.busy || !this.enabled) return;
    this.master = i;
    this.propagate(i, dx, dy);
  }

  /** 折叠、软换行、编辑改变高度后，让从侧重新对准最近的主侧。 */
  private onLayout() {
    if (this.busy || this.frame || !this.enabled) return;
    // 都停在顶部时不对齐，否则首行附近的差异会被移出视野。
    if (this.views.every((v) => v.scrollDOM.scrollTop < 1)) return;
    this.propagate(this.master, false, true);
  }

  private propagate(from: number, dx: boolean, dy: boolean) {
    this.busy++;
    try {
      const visit = (m: number, s: number) => {
        if (s < 0 || s >= this.views.length) return;
        if (dy) this.syncVertical(m, s);
        if (dx) this.set(s, this.views[s].scrollDOM.scrollTop, this.views[m].scrollDOM.scrollLeft);
        visit(s, s + (s - m));
      };
      visit(from, from + 1);
      visit(from, from - 1);
    } finally {
      this.busy--;
    }
  }

  private syncVertical(m: number, s: number) {
    const mv = this.views[m];
    const sv = this.views[s];
    if (!mv.state.doc.length) return;
    const top = mv.scrollDOM.scrollTop;
    const target = this.opts.aligned?.() ? top : syncedScrollTop(geometry(mv), geometry(sv), top, this.opts.pairs(Math.min(m, s)), m < s);
    this.set(s, target, sv.scrollDOM.scrollLeft);
  }

  private set(i: number, top: number, left: number) {
    const el = this.views[i].scrollDOM;
    if (Math.abs(el.scrollTop - top) < 0.5 && Math.abs(el.scrollLeft - left) < 0.5) return;
    el.scrollTop = top;
    el.scrollLeft = left;
    // 读回：写入值会被限制在可滚动范围内。
    if (el.scrollTop === this.settled[i].top && el.scrollLeft === this.settled[i].left) return;
    this.settled[i] = { top: el.scrollTop, left: el.scrollLeft };
    flushScroll(this.views[i]);
  }

  /** 让某处差异在各侧都可见；ranges 与 views 一一对应。 */
  makeVisible(master: number, ranges: readonly LineRange[], animate = true) {
    this.cancelAnimation();
    const goal = targetOffsets(
      this.views.map((v, i) => {
        const n = v.state.doc.lines;
        const [s, e] = ranges[i];
        const lh = v.state.facet(lineHeightFacet);
        const el = v.scrollDOM;
        return { top: lineTop(v, Math.min(s, n)), bottom: e < n ? lineBottom(v, e) : lineBottom(v, n - 1) + lh * (e + 1 - n), lineHeight: lh, viewHeight: el.clientHeight, maxScroll: el.scrollHeight - el.clientHeight };
      }),
    );
    this.master = master;
    const start = this.views.map((v) => v.scrollDOM.scrollTop);
    const place = (tops: number[]) => {
      this.busy++;
      try {
        tops.forEach((t, i) => this.set(i, t, 0));
      } finally {
        this.busy--;
      }
    };
    const far = Math.abs(goal[master] - start[master]) > 20 * this.views[master].scrollDOM.clientHeight;
    if (!animate || far || this.views[master].scrollDOM.clientHeight === 0) return place(goal);
    const t0 = performance.now();
    const tick = (now: number) => {
      const p = Math.min(1, Math.max(0, (now - t0) / JUMP_MS));
      if (p >= 1) {
        this.frame = 0;
        return place(goal);
      }
      const y = start[master] + (goal[master] - start[master]) * ease(p);
      place(goal.map((g, i) => (i === master ? y : anchorOffset({ m1: start[master], m2: goal[master], s1: start[i], s2: g }, y))));
      this.frame = requestAnimationFrame(tick);
    };
    this.frame = requestAnimationFrame(tick);
  }

  cancelAnimation() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.wheelGoal = null;
  }

  /**
   * 接管滚轮。原生滚动在合成线程先行，从侧与分隔条会落后一帧；
   * 在事件里自行滚动可让各部分同帧更新。分隔条也用它把滚轮转给编辑器。
   */
  attachWheel(el: HTMLElement, index: number): () => void {
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.defaultPrevented) return;
      const target = this.views[index].scrollDOM;
      if (!this.enabled && el === target) return;
      const unit = e.deltaMode === 1 ? this.views[index].state.facet(lineHeightFacet) : e.deltaMode === 2 ? target.clientHeight : 1;
      let dx = e.deltaX * unit;
      let dy = e.deltaY * unit;
      if (e.shiftKey && !dx) [dx, dy] = [dy, 0];
      // 触控板斜向滑动时锁定主轴，与系统行为一致。
      if (Math.abs(dy) >= Math.abs(dx)) dx = 0;
      else dy = 0;
      const maxY = target.scrollHeight - target.clientHeight;
      const maxX = target.scrollWidth - target.clientWidth;
      const from = this.wheelGoal?.index === index ? this.wheelGoal.to : target.scrollTop;
      const canY = dy && (dy < 0 ? from > 0 : from < maxY - 0.5);
      const canX = dx && (dx < 0 ? target.scrollLeft > 0 : target.scrollLeft < maxX - 0.5);
      if (!canY && !canX) return;
      e.preventDefault();
      const goal = Math.max(0, Math.min(maxY, from + dy));
      if (canX) target.scrollLeft += dx;
      // 传统滚轮每格跳动约 100px，需要补间；触控板的增量本身已平滑。
      else if (!isMac && Math.abs(dy) >= 50) this.glide(index, goal);
      else {
        this.cancelAnimation();
        target.scrollTop = goal;
      }
      flushScroll(this.views[index]);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }

  private glide(index: number, to: number) {
    this.cancelAnimation();
    this.wheelGoal = { index, to };
    const view = this.views[index];
    const start = view.scrollDOM.scrollTop;
    const t0 = performance.now();
    const tick = (now: number) => {
      const p = Math.min(1, Math.max(0, (now - t0) / WHEEL_MS));
      this.frame = p < 1 ? requestAnimationFrame(tick) : 0;
      view.scrollDOM.scrollTop = start + (to - start) * ease(p);
      if (p >= 1) this.wheelGoal = null;
      flushScroll(view);
    };
    this.frame = requestAnimationFrame(tick);
  }

  destroy() {
    this.cancelAnimation();
    this.offs.forEach((f) => f());
    this.offs = [];
  }
}
