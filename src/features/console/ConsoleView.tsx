import { useCallback, useEffect, useMemo, useRef } from 'react';
import { tr } from '@/i18n';
import { formatShortcut } from '@/actions/registry';
import { services } from '@/services';
import { useProject } from '@/state/project';
import { Select, Toolbar, openContextMenu } from '@/ui';
import type { MenuEntry } from '@/ui';
import { CodeEditor } from '@/ui/editor';
import type { CodeEditorHandle } from '@/ui/editor';
import { consoleExtension, setKinds } from './extension';
import { clearConsole, useConsole } from './store';
import './console.css';

const KIND = { stdout: 0, command: 1, stderr: 2 } as const;

/** Git 工具窗口的 “Console” 标签。 */
export function ConsoleView() {
  const entries = useConsole((s) => s.entries);
  const root = useConsole((s) => s.root);
  const softWrap = useConsole((s) => s.softWrap);
  const repos = useProject((s) => s.repos);
  const editor = useRef<CodeEditorHandle>(null);
  const follow = useRef(true);

  const { text, kinds } = useMemo(() => {
    const shown = root ? entries.filter((e) => e.root === root) : entries;
    const parts: string[] = [];
    const kinds: number[] = [];
    let previous: string | null = null;
    for (const e of shown) {
      // 每条命令之间空一行，与 IDEA 控制台一致。
      if (e.kind === 'command' && previous) {
        parts.push('');
        kinds.push(0);
      }
      previous = e.kind;
      parts.push(e.text);
      for (let n = e.text.split('\n').length; n > 0; n--) kinds.push(KIND[e.kind]);
    }
    return { text: parts.length ? `${parts.join('\n')}\n` : '', kinds: Uint8Array.from(kinds) };
  }, [entries, root]);

  const toEnd = useCallback(() => {
    const v = editor.current?.view;
    if (v) v.scrollDOM.scrollTop = v.scrollDOM.scrollHeight;
  }, []);

  useEffect(() => {
    const v = editor.current?.view;
    if (!v) return;
    v.dispatch({ effects: setKinds.of(kinds) });
    if (follow.current) {
      toEnd();
      // CodeMirror 量出真实行高后总高度会变化，再补一次。
      requestAnimationFrame(toEnd);
    }
  }, [text, kinds, toEnd]);

  const onReady = useCallback((h: CodeEditorHandle | null) => {
    if (!h) return;
    const el = h.view.scrollDOM;
    // 用户向上滚动时停止跟随，回到底部后恢复。
    el.addEventListener('scroll', () => (follow.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 24), { passive: true });
  }, []);

  const menu = (): MenuEntry[] => {
    const v = editor.current!.view;
    const sel = v.state.selection.main;
    return [
      { text: tr('Copy', '复制'), icon: 'copy', shortcut: formatShortcut('Mod+C'), disabled: sel.empty, run: () => services.copyToClipboard(v.state.sliceDoc(sel.from, sel.to)) },
      { text: tr('Copy All', '全部复制'), disabled: !text, run: () => services.copyToClipboard(text) },
      { text: tr('Find…', '查找…'), icon: 'search', shortcut: formatShortcut('Mod+F'), run: () => editor.current!.openFind() },
      '-',
      { text: tr('Clear All', '全部清除'), icon: 'delete', disabled: !entries.length, run: clearConsole },
    ];
  };

  return (
    <div className="console">
      <Toolbar
        vertical
        label={tr('Console', '控制台')}
        items={[
          { icon: 'softWrap', text: tr('Soft-Wrap', '自动换行'), checked: softWrap, run: () => useConsole.setState({ softWrap: !softWrap }) },
          { icon: 'playLast', text: tr('Scroll to the End', '滚动到末尾'), run: () => ((follow.current = true), toEnd()) },
          { icon: 'delete', text: tr('Clear All', '全部清除'), disabled: !entries.length, run: () => void clearConsole() },
        ]}
      />
      <div className="console-main">
        {repos.length > 1 && (
          <div className="console-filter">
            <Select
              value={root}
              onChange={(r) => useConsole.setState({ root: r })}
              options={[{ value: null as string | null, label: tr('All Repositories', '全部仓库') }, ...repos.map((r) => ({ value: r.root as string | null, label: r.name }))]}
              aria-label={tr('Repository', '仓库')}
            />
          </div>
        )}
        <div className="console-editor">
          <CodeEditor ref={editor} value={text} docKey={`console:${root ?? ''}`} readOnly lineNumbers={false} caretRow={false} softWrap={softWrap} extensions={consoleExtension} onReady={onReady} onContextMenu={(e) => openContextMenu(e, menu)} />
        </div>
      </div>
    </div>
  );
}
