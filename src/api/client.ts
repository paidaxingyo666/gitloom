/**
 * 与后端通信的唯一出口。桌面应用里走 Tauri invoke；浏览器开发/测试时走本地 devserver。
 * 浏览器模式的地址与令牌来自 URL：?dev=4517&token=xxx
 */
import type { CommandName, Commands, EventName, Events } from './contract';

export interface RpcErrorShape {
  code: string;
  message: string;
  details?: any;
}

export class RpcError extends Error {
  code: string;
  details?: any;
  constructor(e: RpcErrorShape) {
    super(e.message);
    this.name = 'RpcError';
    this.code = e.code;
    this.details = e.details;
  }
  get canceled() {
    return this.code === 'canceled';
  }
}

export function toRpcError(e: unknown): RpcError {
  if (e instanceof RpcError) return e;
  if (e && typeof e === 'object' && 'code' in e && 'message' in e) return new RpcError(e as RpcErrorShape);
  return new RpcError({ code: 'internal', message: e instanceof Error ? e.message : String(e) });
}

export const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

interface Transport {
  call(cmd: string, args: unknown): Promise<any>;
  subscribe(cb: (name: string, payload: any) => void): void;
}

function tauriTransport(): Transport {
  return {
    async call(cmd, args) {
      const { invoke } = await import('@tauri-apps/api/core');
      return invoke('rpc', { cmd, args });
    },
    subscribe(cb) {
      void import('@tauri-apps/api/event').then(({ listen }) =>
        listen<{ name: string; payload: any }>('app-event', (e) => cb(e.payload.name, e.payload.payload)),
      );
    },
  };
}

function devTransport(): Transport {
  const q = new URLSearchParams(window.location.search);
  const base = `http://127.0.0.1:${q.get('dev') ?? '4517'}`;
  const token = q.get('token') ?? '';
  return {
    async call(cmd, args) {
      const r = await fetch(`${base}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-token': token },
        body: JSON.stringify({ cmd, args }),
      });
      if (!r.ok) throw new RpcError({ code: 'transport', message: `HTTP ${r.status}` });
      const j = await r.json();
      if ('err' in j) throw new RpcError(j.err);
      return j.ok;
    },
    subscribe(cb) {
      const es = new EventSource(`${base}/events?token=${encodeURIComponent(token)}`);
      es.onmessage = (m) => {
        const e = JSON.parse(m.data);
        cb(e.name, e.payload);
      };
    },
  };
}

let transport: Transport | null = null;
const listeners = new Map<string, Set<(p: any) => void>>();

function getTransport(): Transport {
  if (!transport) {
    transport = isTauri ? tauriTransport() : devTransport();
    transport.subscribe((name, payload) => listeners.get(name)?.forEach((l) => l(payload)));
  }
  return transport;
}

/** 测试用：替换传输层。 */
export function setTransport(t: Transport) {
  transport = t;
  t.subscribe((name, payload) => listeners.get(name)?.forEach((l) => l(payload)));
}

/** 调用后端命令。失败时抛出 {@link RpcError}。 */
export async function rpc<K extends CommandName>(cmd: K, args: Commands[K]['args']): Promise<Commands[K]['result']> {
  try {
    return await getTransport().call(cmd, args ?? {});
  } catch (e) {
    throw toRpcError(e);
  }
}

/** 订阅后端事件，返回取消订阅函数。 */
export function on<K extends EventName>(name: K, cb: (payload: Events[K]) => void): () => void {
  getTransport();
  let set = listeners.get(name);
  if (!set) listeners.set(name, (set = new Set()));
  set.add(cb);
  return () => set.delete(cb);
}
