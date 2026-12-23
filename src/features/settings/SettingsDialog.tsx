import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { create } from 'zustand';
import { toRpcError } from '@/api/client';
import type { Settings } from '@/api/contract';
import { tr } from '@/i18n';
import type { DialogProps } from '@/state/dialogs';
import { setUiState } from '@/state/settings';
import { ActionLink, Banner, Checkbox, Dialog, RadioGroup, SearchField, Select, Splitter, TextField, cx } from '@/ui';
import { Tree, TreeState } from '@/ui/tree';
import type { TreeNodeLike } from '@/ui/tree';
import { applyDraft, getPath, isModified, isPathModified, mappingsModified, setDraft, setError, useDraft } from './draft';
import { NumberField } from './numberField';
import { settingsPages } from './pages';
import { fieldText, matches, pageMatches, pathsOf } from './schema';
import type { Field, Group, Page } from './schema';
import './settings.css';

/** 当前页放在 store 中：切换语言会重新挂载整个界面，对话框要停在原处。 */
export const useSettingsView = create<{ page: string; query: string }>(() => ({ page: 'appearance', query: '' }));
const LAST_PAGE = 'settings.lastPage';

interface Node extends TreeNodeLike<Node> {
  page?: Page;
  title: string;
}

function buildTree(pages: Page[], query: string): Node[] {
  const out: Node[] = [];
  for (const page of pages) {
    if (!pageMatches(page, query)) continue;
    const node: Node = { id: page.id, title: page.title, page, children: undefined };
    if (!page.parent) out.push(node);
    else {
      const id = `group:${page.parent}`;
      let g = out.find((n) => n.id === id);
      if (!g) out.push((g = { id, title: page.parent, children: [] }));
      (g.children as Node[]).push(node);
    }
  }
  return out;
}

export function SettingsDialog({ close }: DialogProps<void>) {
  const { page: pageId, query } = useSettingsView();
  const pages = useMemo(settingsPages, []);
  const tree = useMemo(() => buildTree(pages, query), [pages, query]);
  const visible = pages.filter((p) => pageMatches(p, query));
  const page = visible.find((p) => p.id === pageId) ?? visible[0];
  const modified = useDraft(isModified);
  const invalid = useDraft((s) => Object.keys(s.errors).length > 0);
  const [busy, setBusy] = useState(false);
  const [error, setApplyError] = useState<string | null>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const [treeState] = useState(() => new TreeState());
  const currentId = page?.id;
  // 树的选中项跟随当前页：初次打开、搜索后切换到首个命中页时都要同步。
  useEffect(() => {
    if (currentId && !treeState.selected.has(currentId)) treeState.select([currentId]);
  }, [currentId, treeState]);
  const show = (id: string) => {
    useSettingsView.setState({ page: id });
    setUiState(LAST_PAGE, id);
  };
  const apply = async () => {
    setBusy(true);
    setApplyError(null);
    try {
      await applyDraft();
      return true;
    } catch (e) {
      const err = toRpcError(e);
      if (!err.canceled) setApplyError(err.message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={tr('Settings', '设置')}
      width={980}
      height={700}
      minWidth={720}
      minHeight={460}
      sizeKey="settings"
      noPadding
      busy={busy}
      onOk={() => void (modified ? apply().then((ok) => ok && close()) : close())}
      okDisabled={invalid}
      extraButtons={[{ text: tr('Apply', '应用'), disabled: !modified || invalid, run: () => void apply() }]}
    >
      <Splitter direction="horizontal" unit="px" storageKey="settings.treeWidth" defaultSize={240} minFirst={170} minSecond={420} divider="line" className="set" first={
        <div className="set-side" ref={treeRef}>
          <div className="set-search">
            <SearchField
              autoFocus
              width="100%"
              value={query}
              onChange={(q) => useSettingsView.setState({ query: q })}
              onKeyDown={(e) => {
                if (e.key !== 'ArrowDown') return;
                e.preventDefault();
                treeRef.current?.querySelector<HTMLElement>('[role=tree]')?.focus();
              }}
              aria-label={tr('Search settings', '搜索设置')}
            />
          </div>
          <Tree<Node>
            roots={tree}
            state={treeState}
            defaultExpanded
            multi={false}
            ariaLabel={tr('Settings', '设置')}
            searchText={false}
            view={(n) => ({ text: [{ text: n.title, main: true, bold: !!n.children }] })}
            onSelectionChange={([n]) => n?.page && show(n.page.id)}
            empty={tr('Nothing found', '未找到')}
          />
        </div>
      } second={
        <div className="set-main">
          {page ? <PageView key={page.id} page={page} query={query} error={error} onCloseError={() => setApplyError(null)} /> : null}
        </div>
      } />
    </Dialog>
  );
}

function PageView({ page, query, error, onCloseError }: { page: Page; query: string; error: string | null; onCloseError: () => void }) {
  const paths = pathsOf(page);
  const changed = useDraft((s) => (page.id === 'mappings' ? mappingsModified(s) : paths.some((p) => isPathModified(s, p))));
  // 重置后让带内部文本状态的控件重新挂载。
  const [epoch, setEpoch] = useState(0);
  const reset = () => {
    const s = useDraft.getState();
    if (page.id === 'mappings') useDraft.setState({ mappings: s.baseMappings });
    for (const p of paths) {
      setDraft(p as never, getPath(s.base, p as never));
      setError(p, null);
    }
    setEpoch(epoch + 1);
  };
  const Body = page.component;
  return (
    <>
      <div className="set-title">
        <span className="set-crumbs">
          {page.parent && <><span>{page.parent}</span><span className="secondary"> › </span></>}
          {page.title}
        </span>
        {changed && <ActionLink onClick={reset}>{tr('Reset', '重置')}</ActionLink>}
      </div>
      {error && <Banner type="error" onClose={onCloseError}>{error}</Banner>}
      <div className={cx('set-page', Body && 'set-page-fill')} key={epoch}>
        {Body ? <Body /> : page.groups?.map((g, i) => <GroupView key={i} group={g} query={query} />)}
      </div>
    </>
  );
}

function GroupView({ group, query }: { group: Group; query: string }) {
  return (
    <section className="set-group" aria-label={group.title}>
      {group.title && <div className="set-group-title"><span>{group.title}</span></div>}
      {group.fields.map((f, i) => (
        <FieldView key={i} field={f} hit={!!query.trim() && matches(`${group.title ?? ''} ${fieldText(f)}`, query)} />
      ))}
    </section>
  );
}

function FieldView({ field: f, hit }: { field: Field; hit: boolean }) {
  const enabled = useDraft((s) => f.enabled?.(s.draft) ?? true);
  // 依赖该项的条件不满足时，“不可用”的说明才有意义；其余说明始终显示。
  return (
    <div className={cx('set-field', `set-${f.kind}`, f.indent && 'set-indent', hit && 'set-hit', !enabled && 'set-disabled')}>
      <Control f={f} enabled={enabled} />
    </div>
  );
}

const Labeled = ({ f, children }: { f: Field; children: ReactNode }) => (
  <>
    <span className="set-label">{f.label}</span>
    <div className="set-control">
      {children}
      {f.comment && <div className="set-comment">{f.comment}</div>}
    </div>
  </>
);

function Control({ f, enabled }: { f: Field; enabled: boolean }) {
  const value = useDraft((s) => (f.kind === 'custom' ? null : getPath(s.draft, f.path)));
  const number = useDraft((s) => (f.kind === 'checkNumber' ? (getPath(s.draft, f.number) as number) : 0));
  switch (f.kind) {
    case 'check':
      return <Checkbox checked={value} disabled={!enabled} onChange={(v) => setDraft(f.path, v)} comment={f.comment}>{f.label}</Checkbox>;
    case 'checkNumber': {
      const [before, after] = f.label.split('{0}');
      return (
        <div className="set-inline">
          <Checkbox checked={value} disabled={!enabled} onChange={(v) => setDraft(f.path, v)}>{before.trim()}</Checkbox>
          <NumberField id={f.number} value={number} min={f.min} max={f.max} disabled={!enabled || !value} label={f.label.replace('{0}', '')} onChange={(v) => setDraft(f.number, v)} />
          <span>{after.trim()}</span>
        </div>
      );
    }
    case 'number':
      return <Labeled f={f}><NumberField id={f.path} value={value} min={f.min} max={f.max} disabled={!enabled} label={f.label} onChange={(v) => setDraft(f.path, v)} /></Labeled>;
    case 'select':
      return <Labeled f={f}><Select value={value as string} options={f.options} disabled={!enabled} onChange={(v) => setDraft(f.path, v)} aria-label={f.label} /></Labeled>;
    case 'radio':
      return <Labeled f={f}><RadioGroup value={value as string} label={f.label} horizontal options={f.options.map((o) => ({ ...o, disabled: !enabled }))} onChange={(v) => setDraft(f.path, v)} /></Labeled>;
    case 'text':
      return <Labeled f={f}><TextField value={value as string} mono={f.mono} placeholder={f.placeholder} disabled={!enabled} onChange={(v) => setDraft(f.path, v)} aria-label={f.label} style={{ width: '100%' }} /></Labeled>;
    case 'custom':
      return <Labeled f={f}><f.component /></Labeled>;
  }
}

/** 打开时定位的页：参数优先，否则停在上次浏览的页。 */
export function initialPage(page: string | undefined, ui: Settings['ui']) {
  return page ?? (ui[LAST_PAGE] as string | undefined) ?? 'appearance';
}
