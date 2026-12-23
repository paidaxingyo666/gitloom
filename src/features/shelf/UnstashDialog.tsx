/** “Unstash…”：弹出或应用，可恢复索引，或在新分支上展开。 */
import { useState } from 'react';
import type { StashEntry } from '@/api/contract';
import { cleanBranchName } from '@/features/branches/names';
import { validateBranchName } from '@/features/branches/nameValidation';
import { tr } from '@/i18n';
import { isMac, isWindows } from '@/platform';
import type { DialogProps } from '@/state/dialogs';
import { useProject } from '@/state/project';
import { Checkbox, Dialog, TextField } from '@/ui';
import { repoName, stashRef } from './stashOps';
import './shelf.css';

export interface UnstashChoice {
  branch: string;
  pop: boolean;
  reinstateIndex: boolean;
}

export function UnstashDialog({ entry, close }: DialogProps<UnstashChoice> & { entry: StashEntry }) {
  const repo = useProject((s) => s.repos.find((r) => r.root === entry.root));
  const [text, setText] = useState('');
  const [pop, setPop] = useState(false);
  const [index, setIndex] = useState(false);
  const branch = cleanBranchName(text);
  const issue = branch && repo ? validateBranchName({ text, repos: [repo], operation: 'create', overwrite: false, canOverwrite: false, allowPartial: false, onApply: true, ignoreCase: isMac || isWindows }) : null;
  const error = issue?.level === 'error' ? issue.lines.join('\n') : undefined;
  return (
    <Dialog
      title={tr(`Unstash Changes in ${repoName(entry.root)}`, `在 ${repoName(entry.root)} 中取消贮藏更改`)}
      width={460}
      okText={branch ? tr('Branch', '分支') : pop ? tr('Pop Stash', '弹出贮藏') : tr('Apply Stash', '应用贮藏')}
      okDisabled={!!error}
      okTooltip={error}
      onOk={() => close({ branch, pop, reinstateIndex: index })}
    >
      <div className="shelf-form">
        <span>{tr('Stash:', '贮藏：')}</span>
        <span className="ellipsis" title={entry.message}>{`${stashRef(entry)}  ${entry.message}`}</span>
        <span>{tr('Current branch:', '当前分支：')}</span>
        <span className="ellipsis">{repo?.branch ?? tr('(no branch)', '（无分支）')}</span>
        <span>{tr('As new branch:', '作为新分支：')}</span>
        <TextField value={text} onChange={setText} error={error} warning={issue?.level === 'warning' ? issue.lines.join('\n') : undefined} autoFocus aria-label={tr('As new branch:', '作为新分支：')} />
        <div className="shelf-indent">
          <Checkbox checked={pop} onChange={setPop} disabled={!!branch}>{tr('Pop stash', '弹出贮藏')}</Checkbox>
        </div>
        <div className="shelf-indent">
          <Checkbox checked={index} onChange={setIndex} disabled={!!branch}>{tr('Reinstate index', '恢复索引')}</Checkbox>
        </div>
      </div>
    </Dialog>
  );
}
