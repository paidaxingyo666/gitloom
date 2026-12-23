/** Push Rejected：选择合并或变基后更新并重推。 */
import { useEffect, useRef, useState } from 'react';
import type { PushResult } from '@/api/contract';
import { tr } from '@/i18n';
import type { DialogProps } from '@/state/dialogs';
import { getSettings } from '@/state/settings';
import { Checkbox, Dialog, Icon } from '@/ui';
import { isMulti, repoName } from '../common';
import '../sync.css';

export interface RejectedChoice {
  method: 'merge' | 'rebase';
  remember: boolean;
}

/** 首段：说明哪些仓库的推送被拒。 */
export function rejectedText(rejected: Pick<PushResult, 'root' | 'source'>[], multi: boolean, name: (root: string) => string): string {
  const [first] = rejected;
  if (!multi) return tr(`Push of the current branch "${first.source}" was rejected.`, `当前分支“${first.source}”的推送被拒绝。`);
  if (rejected.length === 1) return tr(`Push of the current branch "${first.source}" in repository "${name(first.root)}" was rejected.`, `仓库“${name(first.root)}”中当前分支“${first.source}”的推送被拒绝。`);
  if (rejected.every((r) => r.source === first.source))
    return [tr(`Push of the current branch "${first.source}" was rejected.`, `当前分支“${first.source}”的推送被拒绝。`), ...rejected.map((r) => name(r.root))].join('\n');
  return [tr('Push of the current branch was rejected:', '当前分支的推送被拒绝：'), ...rejected.map((r) => tr(`${r.source} in ${name(r.root)}`, `${name(r.root)} 中的 ${r.source}`))].join('\n');
}

export function RejectedDialog({ close, rejected, risky }: DialogProps<RejectedChoice> & { rejected: PushResult[]; /** 变基会涉及解决过冲突的合并提交。 */ risky: boolean }) {
  const [remember, setRemember] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const rebaseFirst = !risky && getSettings().git.updateMethod === 'rebase';
  const merge = { text: tr('Merge', '合并'), run: () => close({ method: 'merge', remember }) };
  const rebase = { text: risky ? tr('Rebase Anyway', '仍然变基') : tr('Rebase', '变基'), run: () => close({ method: 'rebase', remember }) };
  const cancel = tr('Cancel', '取消');
  const [ok, other] = rebaseFirst ? [rebase, merge] : [merge, rebase];
  const focus = risky ? cancel : other.text;

  // 与 IDEA 相同：焦点不落在默认按钮上，Enter 与 Space 因此对应两种方式。
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      const buttons = body.current?.closest('[role="dialog"]')?.querySelectorAll<HTMLButtonElement>('button') ?? [];
      [...buttons].find((b) => b.textContent === focus)?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [focus]);

  return (
    <Dialog title={tr('Push Rejected', '推送被拒绝')} width={520} okText={ok.text} onOk={ok.run} extraButtons={[other]} cancelText={cancel}>
      <div ref={body} className="sync-message">
        <Icon name="dialogWarning" />
        <div>
          <p>{rejectedText(rejected, isMulti(), repoName)}</p>
          <p>{tr('Remote changes need to be merged before pushing.', '推送前需要先合并远程更改。')}</p>
          {risky && (
            <p>
              {tr('In this case ', '这种情况下')}
              <b>{tr('merge is highly recommended', '强烈建议合并')}</b>
              {tr(', because there are non-pushed merge commits. Rebasing them can lead to problems.', '，因为存在尚未推送的合并提交，对它们变基可能出现问题。')}
            </p>
          )}
          <Checkbox checked={remember} onChange={setRemember} className="sync-remember">
            {tr('Remember the update method and update silently in the future. Change this later in Settings | Version Control.', '记住更新方式，以后静默更新。可在“设置 | 版本控制”中更改。')}
          </Checkbox>
        </div>
      </div>
    </Dialog>
  );
}
