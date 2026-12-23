/** 提交表上方的工具栏：文本、分支、用户、日期、路径过滤与图选项、刷新等按钮。 */
import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { tr } from '@/i18n';
import { useProject } from '@/state/project';
import { cx, Icon, IconButton, MenuButtonPopup, SearchField, tip, Toolbar } from '@/ui';
import type { Anchor, ToolbarItem } from '@/ui';
import { branchValueText, dateText, userValueText, valuesText } from './filters';
import { openBranchFilter, openDateFilter, openPathFilter, openUserFilter, pathsLabel } from './filterPopups';
import type { LogModel } from './model';
import { setTabProp, useTabProp } from './tabs';
import { graphOptionsChanged, graphOptionsMenu, viewOptionsMenu } from './viewMenus';

export function FilterBar({ model }: { model: LogModel }) {
  const filter = model.state((s) => s.filter);
  const repos = useProject((s) => s.repos);
  const row = useRef<HTMLDivElement>(null);
  const find = (key: string): Anchor => row.current?.querySelector(`[data-filter="${key}"]`) ?? row.current;

  const item = (key: string, name: string, value: string, tooltip: string, open: (a: Anchor) => unknown, clear: () => unknown): ToolbarItem => ({
    // 文字变化会改变宽度，换键以便工具栏重新计算是否放得下。
    key: `${key}:${value}`,
    render: <FilterButton id={key} name={name} value={value} tooltip={tooltip} onOpen={open} onClear={() => void clear()} />,
    overflow: { text: value ? `${name}: ${value}` : name, run: () => void open(find(key)) },
  });
  const { branches, users } = filter;
  const date = dateText(filter);
  const paths = pathsLabel(filter, repos);
  const filters: ToolbarItem[] = [
    item('branch', tr('Branch', '分支'), branches ? valuesText(branches, branchValueText) : '', branches?.join(', ') ?? '', (a) => openBranchFilter(model, a), () => model.updateFilter({ branches: undefined })),
    item('user', tr('User', '用户'), users ? valuesText(users, userValueText) : '', users?.map(userValueText).join(', ') ?? '', (a) => openUserFilter(model, a), () => model.updateFilter({ users: undefined })),
    item('date', tr('Date', '日期'), date, date, (a) => openDateFilter(model, a), () => model.updateFilter({ after: undefined, before: undefined })),
    item('paths', tr('Paths', '路径'), paths?.text ?? '', paths?.tooltip ?? '', (a) => openPathFilter(model, a), () => model.updateFilter({ paths: undefined, roots: undefined })),
    { key: 'graph', render: <GraphOptionsButton model={model} />, overflow: { text: tr('Graph Options', '图选项'), submenu: () => graphOptionsMenu(model) } },
  ];
  return (
    <div className="log-toolbar" ref={row}>
      <TextFilter model={model} />
      <Toolbar className="log-toolbar-filters" label={tr('Log filters', '日志过滤')} items={filters} />
      <Toolbar
        noOverflow
        className="log-toolbar-right"
        label={tr('Log actions', '日志操作')}
        items={['log.refresh', 'log.cherryPick', { icon: 'viewOptions', text: tr('View Options', '视图选项'), key: 'view', menu: () => viewOptionsMenu(model, row.current?.querySelector('.log-toolbar-right') ?? row.current) }, 'log.goTo']}
      />
    </div>
  );
}

function TextFilter({ model }: { model: LogModel }) {
  const applied = model.state((s) => s.filter.text ?? '');
  const regex = useTabProp(model.id, 'regex');
  const matchCase = useTabProp(model.id, 'matchCase');
  const [text, setText] = useState(applied);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => setText(applied), [applied]);
  useEffect(() => {
    model.filterInput = input.current;
    return () => {
      model.filterInput = null;
    };
  }, [model]);

  const apply = (t = text, o = { regex, matchCase }) => void model.updateFilter({ text: t.trim() || undefined, regex: o.regex || undefined, matchCase: o.matchCase || undefined });
  const onKeyDown = (e: KeyboardEvent) => {
    // 从过滤框直接向下回到提交表。
    if (e.key === 'ArrowDown' && !e.altKey) {
      e.preventDefault();
      model.table?.focus();
    }
  };
  return (
    <div className="log-text-filter" onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && text.trim() !== applied && apply()}>
      <SearchField
        ref={input}
        value={text}
        onChange={(v) => {
          setText(v);
          // 清除按钮与 Esc 一次清空内容，立即生效；逐字删除则等到回车或失去焦点。
          if (!v && text.length > 1) apply('');
        }}
        placeholder={tr('Text or hash', '文本或哈希')}
        aria-label={tr('Filter by Commit Message or Hashes', '按提交消息或哈希过滤')}
        options={{ regex, matchCase }}
        onOptionsChange={(o) => {
          setTabProp(model.id, 'regex', !!o.regex);
          setTabProp(model.id, 'matchCase', !!o.matchCase);
          if (text.trim()) apply(text, { regex: !!o.regex, matchCase: !!o.matchCase });
        }}
        historyKey="log.text"
        onHistoryPick={(v) => apply(v)}
        onEnter={() => apply()}
        onEscape={() => model.table?.focus()}
        onKeyDown={onKeyDown}
      />
    </div>
  );
}

function FilterButton({ id, name, value, tooltip, onOpen, onClear }: { id: string; name: string; value: string; tooltip: string; onOpen: (a: Anchor) => unknown; onClear: () => void }) {
  const box = useRef<HTMLSpanElement>(null);
  return (
    <span ref={box} data-filter={id} className={cx('log-filter', value && 'log-filter-set')}>
      <button
        type="button"
        className="log-filter-button"
        aria-haspopup="menu"
        aria-label={value ? `${name}: ${value}` : name}
        {...tip(tooltip ? <span className="log-pre">{tooltip}</span> : null)}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => void onOpen(box.current)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') void onOpen(box.current);
          else if (value && (e.key === 'Delete' || e.key === 'Backspace')) onClear();
          else return;
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        <span className="ellipsis">{value || name}</span>
        {!value && <Icon name="chevronDown" />}
      </button>
      {value && <IconButton icon="closeSmall" size="inline" text={tr('Clear', '清除')} tabIndex={-1} onClick={onClear} />}
    </span>
  );
}

function GraphOptionsButton({ model }: { model: LogModel }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const noMerges = model.state((s) => !!s.filter.noMerges);
  // 订阅相关设置，以便更新圆点。
  useTabProp(model.id, 'sort');
  useTabProp(model.id, 'firstParent');
  const changed = graphOptionsChanged(model, noMerges);
  return (
    <span ref={box} className={cx('log-graph-options', changed && 'log-graph-options-set')}>
      <IconButton icon="intelliSort" text={tr('Graph Options', '图选项')} dropdown active={open} onClick={() => setOpen(!open)} />
      {open && <MenuButtonPopup anchor={box.current} items={() => graphOptionsMenu(model)} label={tr('Graph Options', '图选项')} onClose={() => setOpen(false)} />}
    </span>
  );
}

