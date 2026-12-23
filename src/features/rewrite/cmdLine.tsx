/** Merge 与 Rebase 对话框共用的“命令行”式外观：命令标签、选项标签、Modify options 弹窗。 */
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import type { RepoInfo, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { Icon, IconButton, ListPopup, Select } from '@/ui';
import type { ComboOption } from '@/ui';
import { naturalCompare } from '@/ui/list';
import { isExcluded } from './options';
import type { CmdOption } from './options';

/**
 * Windows 上的 Alt+字母助记键，只在 inside 所在的对话框内生效。
 * macOS 的 Option+字母用于输入特殊字符，IDEA 在 mac 上也不响应助记键。
 */
export function useMnemonics(inside: RefObject<Element | null>, keys: Record<string, () => void>) {
  const latest = useRef(keys);
  latest.current = keys;
  useEffect(() => {
    if (isMac) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.isComposing || !e.code.startsWith('Key')) return;
      const dlg = inside.current?.closest('.dlg');
      const run = latest.current[e.code.slice(3)];
      if (!run || !dlg?.contains(e.target as Node)) return;
      e.preventDefault();
      e.stopPropagation();
      run();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [inside]);
}

/** 带助记键下划线的文字；只在 Windows 上标出。 */
export function Mnemonic({ text, letter }: { text: string; letter: string }) {
  const i = text.toUpperCase().indexOf(letter);
  if (isMac) return <>{text}</>;
  if (i < 0) return <>{text}(<u>{letter}</u>)</>;
  return (
    <>
      {text.slice(0, i)}
      <u>{text[i]}</u>
      {text.slice(i + 1)}
    </>
  );
}

export function CmdLabel({ children, width }: { children: ReactNode; width?: number }) {
  return (
    <span className="rewrite-cmd-label mono" style={{ minWidth: width }}>
      {children}
    </span>
  );
}

export function CmdRepo(p: { repos: RepoInfo[]; value: Root; onChange: (r: Root) => void }) {
  if (p.repos.length < 2) return null;
  return <Select className="rewrite-cmd-repo" aria-label={tr('Git Root', 'Git 根')} value={p.value} onChange={p.onChange} options={p.repos.map((r) => ({ value: r.root, label: r.name }))} />;
}

export function OptionChips<T extends string>(p: { options: readonly CmdOption<T>[]; selected: ReadonlySet<T>; onRemove: (id: T) => void }) {
  const shown = p.options.filter((o) => p.selected.has(o.id));
  if (!shown.length) return null;
  return (
    <div className="rewrite-chips">
      {shown.map((o) => (
        <span key={o.id} className="rewrite-chip mono" data-option={o.id}>
          {o.flag}
          <IconButton icon="closeSmall" size="inline" text={tr(`Remove ${o.flag}`, `移除 ${o.flag}`)} onClick={() => p.onRemove(o.id)} />
        </span>
      ))}
    </div>
  );
}

/** 底部左侧的 Modify options 链接与弹窗。 */
export function OptionsLink<T extends string>(p: { title: string; options: readonly CmdOption<T>[]; selected: ReadonlySet<T>; onToggle: (id: T) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  useMnemonics(ref, { M: () => setOpen(true) });
  return (
    <>
      <button
        ref={ref}
        type="button"
        className="link link-dropdown"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowDown') return;
          e.preventDefault();
          setOpen(true);
        }}
      >
        <span>
          <Mnemonic text={tr('Modify options', '修改选项')} letter="M" />
        </span>
        <Icon name="chevronDown" />
      </button>
      {open && (
        <ListPopup
          className="rewrite-options"
          title={p.title}
          anchor={ref}
          items={p.options.map((o) => ({
            value: o.id,
            text: o.text(),
            trailing: o.flag,
            checked: p.selected.has(o.id),
            disabled: isExcluded(o, p.selected),
            separatorAbove: o.separatorAbove,
            searchText: `${o.text()} ${o.flag ?? ''}`,
          }))}
          onChoose={(id) => {
            setOpen(false);
            p.onToggle(id);
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

export type RefKindName = 'local' | 'remote' | 'tag';

/** 引用补全候选：本地、远程、标签依次排列。 */
export function refOptions(repo: RepoInfo | undefined, kinds: readonly RefKindName[] = ['local', 'remote', 'tag']): ComboOption[] {
  if (!repo) return [];
  const names = (list: { name: string }[], icon: string) => list.map((r) => ({ value: r.name, icon })).sort((a, b) => naturalCompare(a.value, b.value));
  return kinds.flatMap((k) => (k === 'local' ? names(repo.localBranches, 'branch') : k === 'remote' ? names(repo.remoteBranches, 'branch') : names(repo.tags, 'tag')));
}

export const flexField = (basis: number): CSSProperties => ({ flex: `1 1 ${basis}px`, minWidth: 0 });
