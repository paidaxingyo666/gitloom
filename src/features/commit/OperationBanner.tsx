/** 合并、变基、拣选、还原进行中的提示条。每个处于该状态的仓库一条。 */
import type { RepoInfo } from '@/api/contract';
import { operationText } from '@/app/repoOps';
import { guard, hasService } from '@/app/serviceUtil';
import { tr } from '@/i18n';
import { services } from '@/services';
import type { Services } from '@/services';
import { useProject } from '@/state/project';
import { Banner, type BannerAction } from '@/ui';

const ACTIVE = ['merging', 'rebasing', 'cherryPicking', 'reverting'];

function actionsOf(r: RepoInfo): BannerAction[] {
  const add = (need: keyof Services, text: string, run: () => unknown) => hasService(need) && { text, run: () => void guard(() => tr('Operation Failed', '操作失败'), run) };
  const conflicts = r.conflictCount > 0;
  return [
    conflicts && add('resolveConflicts', tr('Resolve…', '解决…'), () => services.resolveConflicts([r.root])),
    !conflicts && r.state === 'rebasing' && add('continueRebase', tr('Continue', '继续'), () => services.continueRebase(r.root)),
    !conflicts && r.state === 'cherryPicking' && add('continueRebase', tr('Continue', '继续'), () => services.continueRebase(r.root)),
    r.state === 'rebasing' && add('skipOperation', tr('Skip', '跳过'), () => services.skipOperation(r.root)),
    add('abortOperation', tr('Abort', '中止'), () => services.abortOperation(r.root)),
  ].filter((a) => !!a);
}

export function OperationBanners() {
  const repos = useProject((s) => s.repos);
  const multi = repos.length > 1;
  return repos
    .filter((r) => ACTIVE.includes(r.state))
    .map((r) => (
      <Banner key={r.root} type={r.conflictCount ? 'warning' : 'info'} className="cmt-banner" actions={actionsOf(r)}>
        {multi ? `${r.name}: ${operationText(r)}` : operationText(r)}
        {r.state === 'merging' && !r.conflictCount && <span className="secondary"> {tr('Commit to finish the merge', '提交以完成合并')}</span>}
      </Banner>
    ));
}
