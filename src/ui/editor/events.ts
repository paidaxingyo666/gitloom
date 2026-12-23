/** 编辑器几何变化的广播：分隔条、概览条与同步滚动都依赖它在同一帧内重绘。 */
import { type EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';

export type GeometryEvent = 'scroll' | 'layout';
type Listener = (e: GeometryEvent) => void;

const hubs = new WeakMap<EditorView, Set<Listener>>();

function emit(view: EditorView, e: GeometryEvent) {
  hubs.get(view)?.forEach((l) => l(e));
}

/**
 * 程序改变滚动位置后立即派发 scroll。浏览器自己的事件要到下一帧才触发，
 * 那时编辑器视口、滑块与分隔条都会晚一帧。
 */
export const flushScroll = (view: EditorView) => view.scrollDOM.dispatchEvent(new Event('scroll'));

/** 滚动时同步回调；高度、内容或尺寸变化时在当前任务末尾、绘制之前回调。 */
export function onGeometry(view: EditorView, cb: Listener): () => void {
  let set = hubs.get(view);
  if (!set) hubs.set(view, (set = new Set()));
  set.add(cb);
  return () => void set.delete(cb);
}

export const geometryEvents = ViewPlugin.fromClass(
  class {
    pending = false;
    alive = true;
    constructor(readonly view: EditorView) {
      view.scrollDOM.addEventListener('scroll', this.onScroll, { passive: true });
    }
    onScroll = () => emit(this.view, 'scroll');
    update(u: ViewUpdate) {
      if (!(u.geometryChanged || u.docChanged || u.viewportChanged) || this.pending) return;
      this.pending = true;
      // 更新过程中不允许读取布局，推迟到微任务；它仍早于本帧绘制。
      queueMicrotask(() => {
        this.pending = false;
        if (this.alive) emit(this.view, 'layout');
      });
    }
    destroy() {
      this.alive = false;
      this.view.scrollDOM.removeEventListener('scroll', this.onScroll);
    }
  },
);
