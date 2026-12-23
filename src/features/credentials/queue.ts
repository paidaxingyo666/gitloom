/** git 发起的交互请求排队：同一时刻只显示一个对话框，后端撤销的请求直接移除。 */
import type { Interaction } from '@/api/contract';

export type Answer = unknown | null;

export interface QueueDeps {
  /** 显示对话框；第二个返回值用于从外部关闭它。取消时结果为 undefined。 */
  show: (i: Interaction) => { result: Promise<unknown>; close: () => void };
  respond: (id: string, value: Answer) => void;
}

export class InteractionQueue {
  private waiting: Interaction[] = [];
  /** 已结束的请求：补取的列表可能比撤销通知晚到。 */
  private done = new Set<string>();
  private current: { id: string; close: () => void; closed: boolean } | null = null;

  constructor(private deps: QueueDeps) {}

  push(i: Interaction) {
    if (this.done.has(i.id) || this.current?.id === i.id || this.waiting.some((w) => w.id === i.id)) return;
    this.waiting.push(i);
    void this.pump();
  }

  /** 请求已在别处得到处理：不再应答。 */
  closed(id: string) {
    this.done.add(id);
    this.waiting = this.waiting.filter((w) => w.id !== id);
    if (this.current?.id === id) {
      this.current.closed = true;
      this.current.close();
    }
  }

  /** 尚未应答的请求；窗口关闭时用来全部取消，避免 git 进程一直等待。 */
  pending(): string[] {
    return [...(this.current ? [this.current.id] : []), ...this.waiting.map((w) => w.id)];
  }

  private async pump() {
    if (this.current) return;
    const next = this.waiting.shift();
    if (!next) return;
    const d = this.deps.show(next);
    const cur = (this.current = { id: next.id, close: d.close, closed: false });
    const value = await d.result;
    this.current = null;
    if (!cur.closed) {
      this.done.add(next.id);
      this.deps.respond(next.id, value ?? null);
    }
    void this.pump();
  }
}
