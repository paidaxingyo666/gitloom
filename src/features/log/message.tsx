/** 提交信息的渲染：网址、邮箱与确实存在的提交哈希显示为链接，其余一律是普通文本。 */
import { useEffect, useMemo, useState } from 'react';
import { rpc } from '@/api/client';
import type { Hash, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { useProject } from '@/state/project';
import { Link, tip } from '@/ui';
import { shortHash } from './format';
import { commitKey } from './source';

export type MessagePart = { t: 'text' | 'url' | 'hash'; text: string };

// 网址末尾的标点通常属于句子而不是网址。
const TOKEN = /(https?:\/\/[^\s<>"'`，。；、（）]+|mailto:[^\s<>"']+)|\b([0-9a-f]{7,40})\b/gi;

export function parseMessage(text: string): MessagePart[] {
  const out: MessagePart[] = [];
  let at = 0;
  for (const m of text.matchAll(TOKEN)) {
    let token = m[0];
    if (m[1]) {
      token = token.replace(/[.,;:!?]+$/, '');
      // 成对的括号属于网址，多出来的右括号不属于。
      while (/[)\]]$/.test(token) && count(token, token.slice(-1)) > count(token, token.endsWith(')') ? '(' : '[')) token = token.slice(0, -1);
    }
    if (m.index > at) out.push({ t: 'text', text: text.slice(at, m.index) });
    out.push({ t: m[1] ? 'url' : 'hash', text: token });
    at = m.index + token.length;
  }
  if (at < text.length) out.push({ t: 'text', text: text.slice(at) });
  return out;
}
const count = (s: string, c: string) => s.split(c).length - 1;

/** 第一个空行之前为标题；标题本身多行时不加粗。 */
export function splitMessage(message: string): { subject: string; body: string; bold: boolean } {
  const text = message.replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, '');
  const i = text.search(/\n[ \t]*\n/);
  const subject = i < 0 ? text : text.slice(0, i);
  return { subject, body: i < 0 ? '' : text.slice(i), bold: !subject.includes('\n') };
}

interface Target {
  root: Root;
  hash: Hash;
}
const LIMIT = 100;
/** 不存在的哈希不缓存：抓取之后可能就有了。 */
const known = new Map<string, Target>();

/** 异步确认哈希是真实提交；先查本仓库，再查其他仓库。 */
function useHashTargets(root: Root, hashes: string[]): ReadonlyMap<string, Target> {
  const key = hashes.join(' ');
  const [targets, setTargets] = useState<ReadonlyMap<string, Target>>(new Map());
  useEffect(() => {
    if (!key) return setTargets(new Map());
    let alive = true;
    const roots = [root, ...useProject.getState().repos.map((r) => r.root).filter((r) => r !== root)];
    const find = async (h: string): Promise<[string, Target] | null> => {
      const k = commitKey(root, h);
      const hit = known.get(k);
      if (hit) return [h, hit];
      for (const r of roots) {
        // 解析失败等同于不是提交，保持普通文本即可。
        const full = await rpc('repo.resolve', { root: r, rev: h }).catch(() => null);
        // 同名的分支或标签也能解析成功，须确认前缀一致。
        if (full?.startsWith(h.toLowerCase())) {
          const t = { root: r, hash: full };
          if (known.size > 2000) known.clear();
          known.set(k, t);
          return [h, t];
        }
      }
      return null;
    };
    void Promise.all(key.split(' ').map(find)).then((list) => alive && setTargets(new Map(list.filter((x): x is [string, Target] => !!x))));
    return () => {
      alive = false;
    };
  }, [root, key]);
  return targets;
}

export function CommitMessage({ root, message, onNavigate }: { root: Root; message: string; onNavigate: (root: Root, hash: Hash) => void }) {
  const { subject, body, bold } = useMemo(() => splitMessage(message), [message]);
  const [head, rest] = useMemo(() => [parseMessage(subject), parseMessage(body)], [subject, body]);
  const hashes = useMemo(() => [...new Set([...head, ...rest].filter((p) => p.t === 'hash').map((p) => p.text))].slice(0, LIMIT), [head, rest]);
  const targets = useHashTargets(root, hashes);
  const render = (p: MessagePart, i: number) => {
    if (p.t === 'url') return <Link key={i} href={p.text} external={false}>{p.text}</Link>;
    const t = p.t === 'hash' ? targets.get(p.text) : undefined;
    if (!t) return p.text;
    return (
      <a key={i} className="link" role="link" tabIndex={0} {...tip(tr(`Go to commit ${shortHash(t.hash)}`, `跳转到提交 ${shortHash(t.hash)}`))} onClick={() => onNavigate(t.root, t.hash)} onKeyDown={(e) => e.key === 'Enter' && onNavigate(t.root, t.hash)}>
        {p.text}
      </a>
    );
  };
  return (
    <div className="log-message">
      {subject ? <span className={bold ? 'log-message-subject' : undefined}>{head.map(render)}</span> : <span className="secondary">{tr('(no message)', '（无消息）')}</span>}
      {rest.map(render)}
    </div>
  );
}
