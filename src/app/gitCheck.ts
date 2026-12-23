/** 检查 git 可执行文件：缺失、过旧或被 Xcode 许可拦住时给出修复入口，修复后自动收起提示。 */
import { rpc } from '@/api/client';
import type { GitInfo } from '@/api/contract';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { services } from '@/services';
import { notify, removeNotification } from '@/state/notifications';
import type { NotificationAction, NotificationInput } from '@/state/notifications';
import { reloadRepos } from '@/state/project';
import { useSettingsStore } from '@/state/settings';
import { openExternal } from '@/ui';

const KEY = 'git.executable';
/** 当前已提示的问题；同一问题不重复弹出。 */
let shown: string | null = null;

const configure = (): NotificationAction => ({ text: tr('Configure…', '配置…'), run: () => services.openSettings('git') });
const download = (): NotificationAction => ({ text: tr('Download Git…', '下载 Git…'), keepOpen: true, run: () => openExternal(`https://git-scm.com/downloads/${isMac ? 'mac' : 'win'}`) });

export function gitProblem(git: GitInfo): Pick<NotificationInput, 'title' | 'content' | 'actions'> | null {
  if (git.tooOld) return { title: tr(`Unsupported Git Version ${git.version}`, `不支持的 Git 版本 ${git.version}`), content: tr('At least 2.19 is required', '至少需要 2.19'), actions: [download(), configure()] };
  if (git.ok) return null;
  const error = git.error ?? '';
  if (/xcodebuild -license|Xcode license/i.test(error))
    return { title: tr('Accept XCode/iOS License to Run Git', '接受 XCode/iOS 许可后才能运行 Git'), content: tr('Run “sudo xcodebuild -license” and retry (admin rights required)', '请在终端运行 “sudo xcodebuild -license” 后重试（需要管理员权限）'), actions: [configure()] };
  if (/invalid active developer path|no developer tools were found|xcode-select/i.test(error))
    return {
      title: tr('Git is not installed', '未安装 Git'),
      content: tr('Command Line Tools for Xcode are missing.', '缺少 Xcode 命令行工具。'),
      actions: [{ text: tr('Install…', '安装…'), keepOpen: true, run: async () => void (await rpc('app.installCommandLineTools', {})) }, download(), configure()],
    };
  if (/no such file|cannot find the (file|path)|not found|os error 2\b/i.test(error)) return { title: tr('Git is not installed', '未安装 Git'), content: git.path, actions: [download(), configure()] };
  return { title: tr('Cannot Run Git', '无法运行 Git'), content: error, actions: [configure(), download()] };
}

async function check() {
  const { git } = await rpc('app.info', {});
  const problem = gitProblem(git);
  if (!problem) {
    if (!shown) return;
    shown = null;
    removeNotification(KEY);
    await reloadRepos();
    return;
  }
  const id = JSON.stringify(problem);
  if (id === shown) return;
  shown = id;
  notify({ type: 'error', key: KEY, sticky: true, ...problem });
}

export function initGitCheck() {
  const run = () => void check().catch(() => {});
  run();
  // 用户可能切出去装好了 git，或刚接受了许可。
  window.addEventListener('focus', () => shown && run());
  useSettingsStore.subscribe((s, p) => {
    if (s.settings?.git.executable !== p.settings?.git.executable) run();
  });
}
