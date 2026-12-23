import { useState } from 'react';
import type { CSSProperties } from 'react';
import { shortcutText, getAction, runAction } from '@/actions/registry';
import { tr } from '@/i18n';
import { rpc } from '@/api/client';
import { isMac } from '@/platform';
import { services } from '@/services';
import { activateEditor, closeEditor, useLayout } from '@/state/layout';
import { getRepo } from '@/state/project';
import { Tabs, cx } from '@/ui';
import type { MenuEntry, TabItem } from '@/ui';
import { ErrorBoundary } from '../ErrorBoundary';
import { currentFile } from '../actions/git';
import { joinPath } from '../paths';
import { closeAllEditors } from '../projects';
import { TabContentContext } from '../toolWindowContext';

/** 中央编辑区：差异、合并、文件等标签。没有标签时显示常用操作提示。 */
export function EditorArea({ style }: { style: CSSProperties }) {
  const editors = useLayout((s) => s.editors);
  const active = useLayout((s) => s.activeEditor);
  // 看过的标签保持挂载（保留滚动、撤销历史与未保存内容）；未看过的不预先渲染。
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
  if (active && !seen.has(active)) setSeen(new Set([...seen].filter((id) => editors.some((e) => e.id === id)).concat(active)));

  const menu = (t: TabItem): MenuEntry[] => {
    activateEditor(t.id);
    const f = currentFile();
    const root = f && getRepo(f.root);
    return [
      { text: tr('Close', '关闭'), shortcut: shortcutText('tab.close'), run: () => void closeEditor(t.id) },
      { text: tr('Close Other Tabs', '关闭其他标签'), disabled: editors.length < 2, run: () => void closeAllEditors(t.id) },
      { text: tr('Close All Tabs', '关闭所有标签'), run: () => void closeAllEditors() },
      {
        text: tr('Close Tabs to the Right', '关闭右侧标签'),
        disabled: editors[editors.length - 1]?.id === t.id,
        run: async () => {
          for (const e of editors.slice(editors.findIndex((x) => x.id === t.id) + 1)) if (!(await closeEditor(e.id))) return;
        },
      },
      '-',
      f && { text: tr('Copy Path', '复制路径'), shortcut: shortcutText('file.copyPath'), run: () => services.copyToClipboard(joinPath(f.root, f.path)) },
      f && { text: isMac ? tr('Reveal in Finder', '在访达中显示') : tr('Show in Explorer', '在资源管理器中显示'), disabled: !root, run: async () => void (await rpc('app.revealInFileManager', { path: joinPath(f.root, f.path) })) },
      f && '-',
      f && 'file.showHistory',
      f && 'file.annotate',
    ];
  };

  return (
    <section className="editors island" style={style} data-editor-area tabIndex={-1} aria-label={tr('Editor', '编辑器')}>
      {!!editors.length && (
        <Tabs
          variant="editor"
          tabs={editors.map((e) => ({ id: e.id, title: e.title, icon: e.icon, tooltip: e.tooltip, italic: e.preview, closable: true }))}
          active={active}
          onSelect={activateEditor}
          onClose={(id) => void closeEditor(id)}
          onReorder={(from, to) =>
            useLayout.setState((s) => {
              const list = [...s.editors];
              list.splice(to, 0, ...list.splice(from, 1));
              return { editors: list };
            })
          }
          onDoubleClick={(t) => {
            // 双击：预览标签转为固定标签；已固定的则让底部窗口让位。
            if (editors.find((e) => e.id === t.id)?.preview) useLayout.setState((s) => ({ editors: s.editors.map((e) => (e.id === t.id ? { ...e, preview: false } : e)) }));
            else runAction('toolWindow.hideAll');
          }}
          contextMenu={menu}
          label={tr('Editor Tabs', '编辑器标签')}
        />
      )}
      <div className="editors-body">
        {!editors.length && <EditorPlaceholder />}
        {editors.map((e) =>
          seen.has(e.id) ? (
            <div key={e.id} className={cx('editors-tab', e.id !== active && 'editors-tab-hidden')} data-editor-active={e.id === active || undefined} role="tabpanel" tabIndex={-1}>
              <TabContentContext value={{ active: e.id === active, headerSlot: null }}>
                <ErrorBoundary compact key={e.id}>
                  <e.component {...e.props} />
                </ErrorBoundary>
              </TabContentContext>
            </div>
          ) : null,
        )}
      </div>
    </section>
  );
}

const HINTS = ['git.commit', 'git.update', 'git.push', 'toolWindow.git', 'app.findAction'];

function EditorPlaceholder() {
  return (
    <div className="editors-empty">
      {HINTS.map(getAction).filter((a) => !!a).map((a) => (
        <button key={a.id} type="button" className="editors-hint" onClick={() => runAction(a.id)}>
          <span>{a.id === 'toolWindow.git' ? tr('Git Tool Window', 'Git 工具窗口') : a.text().replace(/…$/, '')}</span>
          <span className="editors-key">{shortcutText(a.id)}</span>
        </button>
      ))}
    </div>
  );
}
