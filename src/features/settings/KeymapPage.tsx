import { useMemo, useState } from 'react';
import { allActions, defaultShortcutsOf, eventShortcut, formatShortcut, normalizeShortcut } from '@/actions/registry';
import type { Action } from '@/actions/registry';
import { KEYMAP_KEY, parseKeymap } from '@/app/shortcuts';
import type { Keymap } from '@/app/shortcuts';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { openDialog } from '@/state/dialogs';
import type { DialogProps } from '@/state/dialogs';
import { Dialog, Highlighted, Icon, IconButton, SearchField, Select, cx, match, openMenuAt } from '@/ui';
import type { MenuEntry } from '@/ui';
import { VirtualList } from '@/ui/list';
import type { RowSelection } from '@/ui/list';
import { getPath, setDraft, useDraft } from './draft';

type Row = { id: string; header: string } | { id: string; action: Action };
const PATH = `ui.${KEYMAP_KEY}` as const;
const DEFAULT_NAME = isMac ? 'macOS' : 'Windows';

const groupOf = (a: Action): string => {
  if (a.context) {
    const places: Record<string, string> = {
      commit: tr('Commit', '提交'), commitTree: tr('Commit', '提交'), commitMessage: tr('Commit', '提交'), rewriteTodo: tr('Interactive Rebase', '交互式变基'), diff: tr('Diff', '差异'), merge: tr('Merge', '合并'), branches: tr('Branches', '分支'), shelf: tr('Shelf', '搁置'),
      log: tr('Log', '日志'), fileHistory: tr('File History', '文件历史'), selectionHistory: tr('File History', '文件历史'), fileEditor: tr('Editor', '编辑器'), editor: tr('Editor', '编辑器'), filesTree: tr('Files', '文件'),
    };
    return places[a.context.split('.')[0]] ?? tr('Other', '其他');
  }
  const p = a.id.split('.')[0];
  const names: Record<string, string> = {
    git: 'Git', file: 'Git', toolWindow: tr('Tool Windows', '工具窗口'), tab: tr('Tabs', '标签'), view: tr('View', '视图'), window: tr('Window', '窗口'),
    project: tr('Main Menu', '主菜单'), app: tr('Main Menu', '主菜单'),
  };
  return names[p] ?? tr('Other', '其他');
};

const keysIn = (k: Keymap, a: Action) => (k.custom && k.map[a.id]) || defaultShortcutsOf(a);
const sameKeys = (a: string[], b: string[]) => a.map(normalizeShortcut).sort().join() === b.map(normalizeShortcut).sort().join();
const save = (k: Keymap) => setDraft(PATH, JSON.stringify(k));

/** 改动任何一项即转为自定义方案，默认方案本身不可修改（与 IDEA 自动创建副本一致）。 */
function withKeys(k: Keymap, a: Action, keys: string[]): Keymap {
  const map = k.custom ? { ...k.map } : {};
  if (sameKeys(keys, defaultShortcutsOf(a))) delete map[a.id];
  else map[a.id] = keys;
  return { custom: true, map };
}

/** 会同时响应同一按键的其他动作：作用域不同的上下文动作互不影响。 */
function conflicts(k: Keymap, a: Action, key: string): Action[] {
  const n = normalizeShortcut(key);
  return allActions().filter((b) => b.id !== a.id && (!a.context || !b.context || a.context === b.context) && keysIn(k, b).some((s) => normalizeShortcut(s) === n));
}

/** 当前平台的键位：查看、按名称或组合键查找、修改。 */
export function KeymapPage() {
  const raw = useDraft((s) => getPath(s.draft, PATH) as string);
  const keymap = useMemo(() => parseKeymap(raw), [raw]);
  const [query, setQuery] = useState('');
  const [byKey, setByKey] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [selection, setSelection] = useState<RowSelection>();
  const rows = useMemo(() => {
    const groups = new Map<string, Action[]>();
    for (const a of allActions()) {
      if (byKey ? !keysIn(keymap, a).some((k) => formatShortcut(k) === byKey) : !match(query, a.text())) continue;
      const g = groupOf(a);
      groups.set(g, [...(groups.get(g) ?? []), a]);
    }
    return [...groups].sort(([a], [b]) => a.localeCompare(b)).flatMap(([header, list]): Row[] => [
      { id: `#${header}`, header },
      ...list.sort((a, b) => a.text().localeCompare(b.text())).map((action): Row => ({ id: action.id, action })),
    ]);
  }, [query, byKey, keymap]);

  const add = async (a: Action) => {
    const r = await openDialog(ShortcutDialog, { action: a, keymap });
    if (!r) return;
    let next = keymap;
    // 用户选择移除时，把组合键从其他动作上摘掉。
    if (r.steal) for (const b of conflicts(keymap, a, r.key)) next = withKeys(next, b, keysIn(next, b).filter((s) => normalizeShortcut(s) !== normalizeShortcut(r.key)));
    const keys = keysIn(next, a);
    if (!keys.some((s) => normalizeShortcut(s) === normalizeShortcut(r.key))) next = withKeys(next, a, [...keys, r.key]);
    save(next);
  };
  const menu = (a: Action): MenuEntry[] => {
    const keys = keysIn(keymap, a);
    return [
      { text: tr('Add Keyboard Shortcut…', '添加键盘快捷键…'), run: () => add(a) },
      ...(keys.length ? ['-' as const] : []),
      ...keys.map((k) => ({ text: tr(`Remove ${formatShortcut(k)}`, `移除 ${formatShortcut(k)}`), run: () => save(withKeys(keymap, a, keys.filter((s) => s !== k))) })),
      '-',
      { text: tr('Reset Shortcuts', '重置快捷键'), disabled: sameKeys(keys, defaultShortcutsOf(a)), run: () => save(withKeys(keymap, a, defaultShortcutsOf(a))) },
    ];
  };
  const actionAt = (i: number) => {
    const r = rows[i];
    return r && 'action' in r ? r.action : null;
  };
  const changed = Object.keys(keymap.map).length > 0;
  return (
    <div className="set-keymap">
      <div className="set-inline">
        <span>{tr('Keymap:', '键位方案：')}</span>
        <Select
          value={keymap.custom ? 'custom' : 'default'}
          aria-label={tr('Keymap:', '键位方案：')}
          options={[{ value: 'default', label: DEFAULT_NAME }, ...(keymap.custom || changed ? [{ value: 'custom', label: tr(`${DEFAULT_NAME} copy`, `${DEFAULT_NAME} 副本`) }] : [])]}
          onChange={(v) => save({ ...keymap, custom: v === 'custom' })}
        />
        <span style={{ flex: 1 }} />
        <SearchField width={220} value={query} onChange={(v) => (setQuery(v), setByKey(null))} placeholder={tr('Search by name', '按名称搜索')} />
        <IconButton icon="search" text={tr('Find Actions by Shortcut', '按快捷键查找操作')} checked={recording || !!byKey} onClick={() => (setByKey(null), setRecording(!recording && !byKey))} />
      </div>
      {(recording || byKey) && (
        <div
          className="set-record"
          tabIndex={0}
          ref={(el) => { if (recording) el?.focus(); }}
          onKeyDown={(e) => {
            if (e.key === 'Tab') return;
            e.preventDefault();
            e.stopPropagation();
            e.nativeEvent.stopImmediatePropagation();
            if (e.key === 'Escape') return void (setRecording(false), setByKey(null));
            if (/^(Shift|Control|Alt|Meta)$/.test(e.key)) return;
            setByKey(formatShortcut(eventShortcut(e.nativeEvent)));
            setRecording(false);
          }}
        >
          {byKey ?? tr('Press the shortcut to find', '按下要查找的快捷键')}
        </div>
      )}
      <VirtualList
        className="set-keymap-list"
        source={rows}
        multi={false}
        selection={selection}
        onSelectionChange={setSelection}
        ariaLabel={tr('Keymap', '键盘快捷键')}
        empty={tr('Nothing found', '未找到')}
        onActivate={(i) => { const a = actionAt(i); if (a) void add(a); }}
        onContextMenu={(e) => { const a = selection && actionAt(selection.lead); if (a) openMenuAt({ left: e.x, right: e.x, top: e.y, bottom: e.y }, menu(a), { gap: 0 }); }}
        renderRow={(r) => {
          if (!r) return null;
          if ('header' in r) return <div className="vl-content set-key-group">{r.header}</div>;
          const keys = keysIn(keymap, r.action);
          return (
            <div className="vl-content set-key-row">
              {r.action.icon ? <Icon name={r.action.icon} size={16} /> : <span className="set-key-icon" />}
              <span className={cx('ellipsis', !sameKeys(keys, defaultShortcutsOf(r.action)) && 'set-key-changed')}><Highlighted text={r.action.text()} ranges={match(query, r.action.text())?.ranges ?? []} /></span>
              <span className="set-keys">{keys.map((k) => <kbd key={k}>{formatShortcut(k)}</kbd>)}</span>
            </div>
          );
        }}
      />
      <div className="set-comment">{tr('Double-click an action to add a shortcut, right-click it to remove or reset shortcuts.', '双击操作可添加快捷键，右键可移除或重置。')}</div>
    </div>
  );
}

function ShortcutDialog({ action, keymap, close }: DialogProps<{ key: string; steal: boolean }> & { action: Action; keymap: Keymap }) {
  const [key, setKey] = useState('');
  const taken = key ? conflicts(keymap, action, key) : [];
  // 单独的字母或数字会让输入与列表快速搜索失灵；功能键与 Delete、Enter 等不受限。
  const plain = /^(Shift\+)?([A-Z0-9]|Space|Tab|Slash|Backslash|Minus|Equal|BracketLeft|BracketRight|Comma|Period|Backquote|Quote|Semicolon)$/.test(key);
  const done = (steal: boolean) => key && !plain && close({ key, steal });
  return (
    <Dialog
      title={tr('Keyboard Shortcut', '键盘快捷键')}
      width={460}
      okDisabled={!key || plain}
      onOk={() => done(taken.length > 0)}
      okText={taken.length ? tr('Remove', '移除') : undefined}
      extraButtons={taken.length ? [{ text: tr('Leave', '保留'), run: () => done(false) }] : undefined}
    >
      <div className="set-shortcut">
        <div>{action.text()}</div>
        <input
          className="set-record"
          readOnly
          autoFocus
          data-autofocus
          value={key && formatShortcut(key)}
          placeholder={tr('Press the shortcut', '按下快捷键')}
          aria-label={tr('Keyboard Shortcut', '键盘快捷键')}
          onKeyDown={(e) => {
            // 不带修饰键的这几个键仍用于操作对话框。
            if (!e.metaKey && !e.ctrlKey && !e.altKey && ['Tab', 'Escape', 'Enter'].includes(e.key) && !(e.shiftKey && e.key !== 'Tab')) return;
            e.preventDefault();
            e.stopPropagation();
            e.nativeEvent.stopImmediatePropagation();
            if (!/^(Shift|Control|Alt|Meta|AltGraph|CapsLock)$/.test(e.key)) setKey(eventShortcut(e.nativeEvent));
          }}
        />
        {plain && <div className="set-error">{tr('Use a modifier key together with this key', '请与修饰键组合使用')}</div>}
        {!plain && taken.length > 0 && (
          <div role="alert">
            <Icon name="statusWarning" /> {tr('The shortcut is already assigned to other actions. Do you want to remove other assignments?', '该快捷键已分配给其他操作。要移除其他分配吗？')}
            <ul>{taken.map((a) => <li key={a.id}>{a.text()}</li>)}</ul>
          </div>
        )}
      </div>
    </Dialog>
  );
}
