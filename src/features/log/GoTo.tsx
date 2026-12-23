/** “转到哈希/分支/标记”弹窗。 */
import { useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { Root } from '@/api/contract';
import { tr } from '@/i18n';
import { useProject } from '@/state/project';
import { isIme, openOverlay, Popup, ProgressBar, TextField } from '@/ui';
import { rootColors } from '@/ui/changes';
import { moveActive, PopupList } from '@/ui/PopupList';
import type { ListItem } from '@/ui';
import type { LogModel } from './model';

interface Target {
  root: Root;
  name: string;
  rev: string;
}
const MAX = 200;

export function openGoTo(model: LogModel) {
  const close = openOverlay(() => <GoToPopup model={model} onClose={() => close()} />);
}

function GoToPopup({ model, onClose }: { model: LogModel; onClose: () => void }) {
  const repos = useProject((s) => s.repos);
  const [text, setText] = useState('');
  const [active, setActive] = useState(-1);
  const [busy, setBusy] = useState(false);
  const [hidden, setHidden] = useState(false);
  const closed = useRef(false);

  const all = useMemo(() => {
    const colors = rootColors(repos);
    const out: ListItem<Target>[] = [];
    for (const r of repos) {
      const trailing = repos.length > 1 ? <span className="log-goto-root"><span className="log-root-chip" style={{ background: colors.get(r.root) }} />{r.name}</span> : undefined;
      const add = (name: string, icon: string, rev = name) => out.push({ value: { root: r.root, name, rev }, text: name, icon, trailing });
      if (r.head) add('HEAD', 'branchLabel');
      r.localBranches.forEach((b) => add(b.name, b.name === r.branch ? 'currentBranchLabel' : 'branch'));
      r.remoteBranches.forEach((b) => add(b.name, 'branch'));
      r.tags.forEach((t) => add(t.name, 'tag'));
    }
    return out;
  }, [repos]);
  const query = text.trim().toLowerCase();
  const shown = useMemo(() => {
    if (!query) return [];
    const at = (i: ListItem<Target>) => i.text.toLowerCase().indexOf(query);
    const hits = all.filter((i) => at(i) >= 0);
    return hits.sort((a, b) => Number(at(a) > 0) - Number(at(b) > 0)).slice(0, MAX).map((item) => ({ item, ranges: [[at(item), at(item) + query.length] as [number, number]] }));
  }, [all, query]);
  const list = !busy && !hidden && shown.length > 0;

  const go = async (q: string, root?: Root) => {
    if (!q.trim() || busy) return;
    setBusy(true);
    const before = model.state.getState().scroll;
    await model.jumpTo(q, { root });
    if (closed.current) return;
    closed.current = true;
    onClose();
    // 弹窗关闭时焦点会归还给原来的元素，之后再聚焦表格。
    if (model.state.getState().scroll !== before || !before) requestAnimationFrame(() => model.table?.focus());
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (isIme(e.nativeEvent)) return;
    if (list && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) setActive(moveActive(shown, active, e.key === 'ArrowDown' ? 1 : -1));
    else if (list && e.key === 'Tab' && !e.shiftKey) {
      setText(shown[Math.max(0, active)].item.text);
      setHidden(true);
    } else if (e.key === 'Enter') {
      const pick = list && active >= 0 ? shown[active].item.value : null;
      void go(pick ? pick.rev : text, pick?.root);
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <Popup
      anchor={null}
      minWidth={360}
      className="log-goto"
      aria-label={tr('Go to Hash/Branch/Tag', '转到哈希/分支/标记')}
      onClose={() => {
        closed.current = true;
        onClose();
      }}
    >
      <div className="log-goto-title">{tr('Enter hash or branch/tag name:', '输入哈希、分支名或标记名：')}</div>
      <TextField
        value={text}
        readOnly={busy}
        autoFocus
        aria-label={tr('Hash, branch or tag', '哈希、分支或标记')}
        onChange={(v) => {
          setText(v);
          setActive(-1);
          setHidden(false);
        }}
        onKeyDown={onKeyDown}
      />
      <div className="log-goto-progress">{busy && <ProgressBar value={null} />}</div>
      {list && <PopupList id="log-goto-list" items={shown} active={active} maxRows={10} onActive={setActive} onPick={(i) => void go(shown[i].item.value.rev, shown[i].item.value.root)} />}
    </Popup>
  );
}
