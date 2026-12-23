/** GPG 签名状态：只为可见行读取。同时只跑一个请求，避免 Windows 上遗留多个 gpg 进程。 */
import { create } from 'zustand';
import { rpc } from '@/api/client';
import type { LogCommit } from '@/api/contract';
import type { Signature } from './format';
import { commitKey } from './source';

const TTL = 60_000;
const LIMIT = 1000;
interface Entry {
  value: Signature;
  time: number;
}
const useSignatures = create<{ map: ReadonlyMap<string, Entry> }>(() => ({ map: new Map() }));
export const useSignature = (root: string, hash: string): Signature | undefined => useSignatures((s) => s.map.get(commitKey(root, hash))?.value);

let running = false;
let queued: LogCommit[] | null = null;

/** 只执行最新一批；掠过的行不会排队。 */
export async function requestSignatures(rows: LogCommit[]): Promise<void> {
  queued = rows;
  if (running) return;
  running = true;
  try {
    while (queued) {
      const batch: LogCommit[] = queued;
      queued = null;
      const now = Date.now();
      const { map } = useSignatures.getState();
      const need = batch.filter((r) => now - (map.get(commitKey(r.root, r.hash))?.time ?? 0) > TTL);
      if (!need.length) continue;
      // 读取失败时列留空，下次滚动会重试；不为装饰性图标弹通知。
      const list = await rpc('log.details', { commits: need.map((r) => ({ root: r.root, hash: r.hash })), withSignature: true }).catch(() => []);
      const next = new Map(useSignatures.getState().map);
      for (const d of list) next.set(commitKey(d.root, d.hash), { value: d.signature ?? { status: 'none' }, time: now });
      for (const k of next.keys()) {
        if (next.size <= LIMIT) break;
        next.delete(k);
      }
      useSignatures.setState({ map: next });
    }
  } finally {
    running = false;
  }
}
