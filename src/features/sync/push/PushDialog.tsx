/** Push 对话框。只负责收集推送参数，关闭后由 run.ts 在后台执行。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { LogCommit } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { services } from '@/services';
import type { DialogProps } from '@/state/dialogs';
import { notifyError } from '@/state/notifications';
import { getSettings, patchSettings, setUiState } from '@/state/settings';
import { ActionLink, Checkbox, Dialog, Select, Splitter } from '@/ui';
import { TreeState } from '@/ui/tree';
import type { TreeHandle } from '@/ui/tree';
import { prohibited, pushBlocked, specsOf } from './model';
import type { PushModel, RepoRow } from './model';
import { PushChanges } from './PushChanges';
import { buildNodes, PushTree } from './PushTree';
import type { PushNode } from './PushTree';
import { confirmForcePush } from './run';
import type { PushRequest } from './run';
import { targetName } from './texts';
import './push.css';

type TagMode = 'all' | 'followTags';
const TAG_MODE = 'push.tagMode';

export interface PushDialogProps extends DialogProps<PushRequest> {
  model: PushModel;
  /** 来自“提交并推送”：底部可选择以后是否先预览。 */
  afterCommit?: boolean;
}

/** 选中的提交，按仓库与日志顺序；选中仓库节点等于选中其全部待推提交。 */
function pickCommits(rows: RepoRow[], ids: ReadonlySet<string>): { commits: LogCommit[]; single: LogCommit | null } {
  const commits: LogCommit[] = [];
  let whole = false;
  for (const n of buildNodes(rows)) {
    if (ids.has(n.id)) {
      whole = true;
      commits.push(...(n.row.preview?.commits ?? []));
    } else for (const c of n.children ?? []) if (c.type === 'commit' && ids.has(c.id)) commits.push(c.commit);
  }
  return { commits, single: !whole && commits.length === 1 ? commits[0] : null };
}

export function PushDialog({ close, model, afterCommit }: PushDialogProps) {
  const [tree] = useState(() => new TreeState());
  const handle = useRef<TreeHandle<PushNode>>(null);
  const keys = useRef<((e: KeyboardEvent) => void) | null>(null);
  const state = model.use();
  const { rows } = state;
  const multi = rows.length > 1;

  useEffect(() => {
    void model.start();
    return () => model.dispose();
  }, [model]);

  const [ids, setIds] = useState<ReadonlySet<string>>(new Set());
  const onSelect = useCallback((nodes: PushNode[]) => setIds(new Set(nodes.map((n) => n.id))), []);
  const { commits, single } = useMemo(() => pickCommits(rows, ids), [rows, ids]);

  // 载入后还没有任何选择时，选中第一个有提交的仓库，直接看到全部改动。
  const loading = rows.some((r) => r.loading);
  const chosen = useRef(false);
  useEffect(() => {
    if (loading || chosen.current) return;
    chosen.current = true;
    if (tree.selected.size && ids.size) return;
    const first = rows.find((r) => r.checked && r.preview?.commits.length) ?? rows.find((r) => r.preview?.commits.length) ?? rows[0];
    handle.current?.selectNode(first.root);
  }, [loading, rows, ids, tree]);

  const saved = getSettings();
  const [pushTags, setPushTags] = useState(saved.git.pushTags !== 'none');
  const [tagMode, setTagMode] = useState<TagMode>(saved.git.pushTags !== 'none' ? saved.git.pushTags : ((saved.ui[TAG_MODE] as TagMode | undefined) ?? 'all'));
  const [hooks, setHooks] = useState(true);
  const [preview, setPreview] = useState(saved.git.previewPushOnCommitAndPush);
  const hasHook = rows.some((r) => r.preview?.hasPrePushHook);

  const blocked = pushBlocked(state);
  const forbidden = prohibited(state);
  const submit = async (force: boolean) => {
    // 菜单与 Mod+Enter 都可能在状态变化后触发，以最新状态为准。
    const s = model.use.getState();
    if (pushBlocked(s) || (force && prohibited(s))) return;
    const specs = specsOf(s);
    if (force && !(await confirmForcePush(specs))) return;
    const tags: PushRequest['tags'] = pushTags ? tagMode : 'none';
    setUiState(TAG_MODE, tagMode);
    const { git } = getSettings();
    const patch: Partial<typeof git> = {
      ...(tags !== git.pushTags && { pushTags: tags }),
      ...(afterCommit && !preview && git.previewPushOnCommitAndPush && !prohibited(s) && { previewPushProtectedOnly: true }),
    };
    if (Object.keys(patch).length) void patchSettings({ git: patch }).catch((e) => notifyError(tr('Could not save settings', '无法保存设置'), e));
    close({ specs, force, tags, noVerify: hasHook && !hooks });
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented) return;
    if (e.key === 'F2' && !(e.target as Element).closest('input')) {
      e.preventDefault();
      model.edit(e.altKey ? rows.map((r) => r.root) : [rows[0].root]);
      return;
    }
    keys.current?.(e);
  };

  return (
    <Dialog
      title={multi ? tr('Push Commits', '推送提交') : tr(`Push Commits to ${rows[0].name}`, `推送提交到 ${rows[0].name}`)}
      sizeKey="push"
      width={800}
      height={560}
      minWidth={560}
      minHeight={340}
      noPadding
      context="push"
      className="push-dialog"
      okText={tr('Push', '推送')}
      okDisabled={!!blocked}
      okTooltip={blocked ?? undefined}
      onOk={() => void submit(false)}
      okMenu={() => [
        {
          text: tr('Force Push', '强制推送'),
          disabled: !!blocked || !!forbidden,
          disabledReason: forbidden ? tr(`Force push to ${targetName(forbidden)} is prohibited`, `禁止强制推送到 ${targetName(forbidden)}`) : (blocked ?? undefined),
          run: () => submit(true),
        },
        !!forbidden && hasService('openSettings') && { text: tr("Configure protected branches in 'Settings | Version Control | Git'", '在“设置 | 版本控制 | Git”中配置受保护的分支'), run: () => services.openSettings('git') },
      ]}
      footerLeft={
        <span className="push-options">
          <Checkbox checked={pushTags} onChange={setPushTags}>{tr('Push tags:', '推送标签：')}</Checkbox>
          <Select<TagMode>
            value={tagMode}
            onChange={setTagMode}
            disabled={!pushTags}
            aria-label={tr('Push tags', '推送标签')}
            options={[{ value: 'all', label: tr('All', '全部') }, { value: 'followTags', label: tr('Current Branch', '当前分支') }]}
          />
          {hasHook && <Checkbox checked={hooks} onChange={setHooks} className="push-hooks">{tr('Run Git hooks', '运行 Git 钩子')}</Checkbox>}
          {afterCommit && !forbidden && (
            <Checkbox checked={preview} onChange={setPreview} className="push-preview">
              {tr('For Commit and Push to non-protected branches, preview commits before push', '“提交并推送”到非受保护分支时，推送前预览提交')}
            </Checkbox>
          )}
        </span>
      }
    >
      <div className="push-body" onKeyDown={onKeyDown}>
        <Splitter
          direction="horizontal"
          defaultSize={0.5}
          storageKey="push.treeSplit"
          minFirst={160}
          minSecond={160}
          first={
            <div className="push-left">
              <PushTree model={model} state={tree} multi={multi} onSelect={onSelect} handleRef={handle} />
              {multi && (
                <div className="push-edit-all">
                  <ActionLink onClick={() => model.edit(rows.map((r) => r.root))} tooltip={isMac ? '⌥F2' : 'Alt+F2'}>{tr('Edit all targets', '编辑所有目标')}</ActionLink>
                </div>
              )}
            </div>
          }
          second={<PushChanges commits={commits} single={single} keyRef={keys} />}
        />
      </div>
    </Dialog>
  );
}
