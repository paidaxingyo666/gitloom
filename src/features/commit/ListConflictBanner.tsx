/** 修改了属于非活动列表的文件时的横幅（规格 2.10）。启用“部分变更列表”时新行直接进入活动列表，不会出现。 */
import { useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import type { Changelist, FileId } from '@/api/contract';
import { tr } from '@/i18n';
import { services } from '@/services';
import { fileKey, useChanges } from '@/state/changes';
import { openDialog, type DialogProps } from '@/state/dialogs';
import { useProject } from '@/state/project';
import { useSettings, useUiState } from '@/state/settings';
import { Banner, Checkbox, Dialog } from '@/ui';
import { ChangesTree, useChangesTree } from '@/ui/changes';
import { moveItems, setActiveList } from './changelists';
import { listTitle, useChangelistsOn } from './common';
import { changeItem, listGroupId } from './groups';
import { changeKey } from './inclusion';

/** 已出现冲突的文件；ignored 为用户选择忽略。 */
const useConflicts = create<Record<string, 'shown' | 'ignored'>>(() => ({}));

const inactiveList = (lists: readonly Changelist[], f: FileId) => {
  const own = lists.filter((l) => l.changes.some((c) => c.root === f.root && c.path === f.path));
  return own.length && !own.some((l) => l.active) ? own[0] : null;
};

/** text 为编辑器中的当前内容；它在显示期间发生变化即视为修改。 */
export function ListConflictBanner({ file, text }: { file: FileId; text: string }) {
  const lists = useChangelistsOn();
  const partial = useSettings((s) => s.changes.partialChangelistsEnabled);
  const list = useChanges((s) => (lists && !partial && s.snapshot ? inactiveList(s.snapshot.changelists, file) : null));
  const active = useChanges((s) => s.snapshot?.changelists.find((l) => l.active));
  const key = fileKey(file);
  const state = useConflicts((s) => s[key]);
  const seen = useRef({ key, text });
  const id = list?.id;
  useEffect(() => {
    const before = seen.current;
    seen.current = { key, text };
    if (id && before.key === key && before.text !== text && !useConflicts.getState()[key]) useConflicts.setState({ [key]: 'shown' });
  }, [key, text, id]);
  // 移到活动列表、切换活动列表或还原后冲突不复存在，下次修改重新判断。
  useEffect(() => {
    if (!id && useConflicts.getState()[key]) useConflicts.setState(({ [key]: _, ...rest }) => rest, true);
  }, [key, id]);
  if (!list || state !== 'shown') return null;
  return (
    <Banner
      type="warning"
      actions={[
        { text: tr('Move changes', '移动更改'), run: () => void moveChanges(list, file) },
        { text: tr('Switch changelist', '切换变更列表'), run: () => void setActiveList(list.id) },
        { text: tr('Ignore', '忽略'), run: () => useConflicts.setState({ [key]: 'ignored' }) },
        { text: tr('Configure…', '配置…'), run: () => void services.openSettings('changelists') },
      ]}
    >
      {tr('File from non-active changelist is modified', '非活动变更列表中的文件被修改')}
      <span className="secondary"> {tr(`'${listTitle(list)}', active: '${active ? listTitle(active) : ''}'`, `“${listTitle(list)}”，当前活动：“${active ? listTitle(active) : ''}”`)}</span>
    </Banner>
  );
}

async function moveChanges(list: Changelist, file: FileId) {
  const keys = await openDialog(MoveDialog, { listId: list.id, file });
  const { snapshot } = useChanges.getState();
  const now = snapshot?.changelists.find((l) => l.id === list.id);
  const to = snapshot?.changelists.find((l) => l.active);
  if (keys && now && to) await moveItems(now.changes.filter((c) => keys.has(changeKey(now.id, c))).map((c) => changeItem(c, now.id)), to.id);
}

function MoveDialog({ listId, file, close }: DialogProps<Set<string>> & { listId: string; file: FileId }) {
  const list = useChanges((s) => s.snapshot?.changelists.find((l) => l.id === listId));
  const [currentOnly, setCurrentOnly] = useUiState('commit.moveCurrentOnly', false);
  const own = changeKey(listId, file);
  const all = () => new Set(currentOnly ? [own] : list?.changes.map((c) => changeKey(listId, c)));
  const [included, setIncluded] = useState<ReadonlySet<string>>(all);
  const tree = useChangesTree();
  const [groups] = useState(() => (list ? [{ id: listGroupId(listId), kind: 'changelist' as const, title: listTitle(list), items: list.changes.map((c) => changeItem(c, listId)) }] : []));
  const [inclusion, setInclusion] = useState({ included });
  useEffect(() => setInclusion({ included }), [included]);
  useEffect(() => void tree.selectItem({ ...file, key: own }), [tree]);
  // 项目可能已切换。
  const project = useProject((s) => s.project?.id);
  const opened = useRef(project);
  useEffect(() => {
    if (project !== opened.current) close(undefined);
  }, [project]);
  return (
    <Dialog
      title={tr('Move Changes to Active Changelist', '将更改移到活动变更列表')}
      width={600}
      height={420}
      sizeKey="commit.moveConflict"
      noPadding
      okDisabled={!included.size}
      onOk={() => close(new Set(included))}
      footerLeft={
        <Checkbox
          checked={currentOnly}
          onChange={(v) => {
            setCurrentOnly(v);
            setIncluded(new Set(v ? [own] : list?.changes.map((c) => changeKey(listId, c))));
          }}
        >
          {tr('Select current file only', '仅选择当前文件')}
        </Checkbox>
      }
    >
      <div className="cmt-browse">
        <ChangesTree controller={tree} groups={groups} inclusion={inclusion} onInclusionChange={setIncluded} autoFocus />
      </div>
    </Dialog>
  );
}
