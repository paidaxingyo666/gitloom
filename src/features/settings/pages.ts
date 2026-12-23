import { ShelfLocationField } from '@/features/shelf/LocationField';
import { tr } from '@/i18n';
import { ConfirmationsField, ColumnsField, GitExecutableField, MappingsPage, ProtectedBranchesField, UpdatePathsField } from './customFields';
import { KeymapPage } from './KeymapPage';
import type { Page } from './schema';
import { isMac } from '@/platform';

/** 每次调用重新生成，文案随当前语言。 */
export function settingsPages(): Page[] {
  const vcs = tr('Version Control', '版本控制');
  const appearance = tr('Appearance & Behavior', '外观与行为');
  const stagingOff = (s: { git: { stagingAreaEnabled: boolean } }) => !s.git.stagingAreaEnabled;
  const pages: Page[] = [
    {
      id: 'appearance', title: tr('Appearance', '外观'), parent: appearance,
      groups: [
        {
          fields: [
            { kind: 'select', path: 'appearance.theme', label: tr('Theme:', '主题：'), options: [{ value: 'system', label: tr('Sync with OS', '跟随系统') }, { value: 'dark', label: tr('Dark', '深色') }, { value: 'light', label: tr('Light', '浅色') }] },
            { kind: 'select', path: 'appearance.language', label: tr('Language:', '语言：'), options: [{ value: 'system', label: tr('Sync with OS', '跟随系统') }, { value: 'zh', label: '简体中文' }, { value: 'en', label: 'English' }] },
            { kind: 'number', path: 'appearance.uiFontSize', label: tr('Interface font size:', '界面字号：'), min: 9, max: 24 },
            { kind: 'check', path: 'appearance.compactMode', label: tr('Compact mode', '紧凑模式'), comment: tr('UI elements take up less screen space', '界面元素占用更少的屏幕空间') },
            { kind: 'check', path: 'ui.shell.projectColors', label: tr('Use project colors in main toolbar', '在主工具栏使用项目颜色'), comment: tr('Distinguish projects with the toolbar gradient at a glance', '用工具栏的渐变色一眼区分项目') },
          ],
        },
        {
          title: tr('Editor', '编辑器'),
          fields: [
            { kind: 'text', path: 'appearance.editorFont', label: tr('Font:', '字体：'), placeholder: 'JetBrains Mono' },
            { kind: 'number', path: 'appearance.editorFontSize', label: tr('Size:', '字号：'), min: 8, max: 40 },
            {
              kind: 'text', path: 'appearance.externalEditor', label: tr('External editor:', '外部编辑器：'), mono: true, placeholder: 'code -g {file}:{line}',
              comment: tr('Command used by “Jump to Source”. {file} and {line} are replaced. Leave empty to use the system default application.', '“跳到源文件”使用的命令，{file} 与 {line} 会被替换。留空则用系统默认程序打开。'),
            },
          ],
        },
        { title: tr('System Settings', '系统设置'), fields: [{ kind: 'check', path: 'appearance.reopenLastProject', label: tr('Reopen projects on startup', '启动时重新打开项目') }] },
      ],
    },
    { id: 'keymap', title: tr('Keymap', '键盘快捷键'), component: KeymapPage, paths: [isMac ? 'ui.keymap.mac' : 'ui.keymap.win'], keywords: [tr('Keyboard shortcuts', '快捷键 键位')] },
    {
      id: 'mappings', title: tr('Directory Mappings', '目录映射'), parent: vcs, component: MappingsPage,
      keywords: [tr('Unregistered roots Enable automatic mapping detection', '未登记的根 启用自动检测映射')],
    },
    {
      id: 'changelists', title: tr('Changelists', '变更列表'), parent: vcs,
      groups: [
        {
          fields: [
            { kind: 'check', path: 'changes.changelistsEnabled', label: tr('Enable changelists', '启用变更列表'), enabled: stagingOff, comment: tr('Not available while the staging area is enabled', '启用暂存区时不可用') },
            { kind: 'check', path: 'changes.partialChangelistsEnabled', label: tr('Allow putting changes within one file into different changelists', '允许把同一文件中的更改放入不同的变更列表'), enabled: (s) => stagingOff(s) && s.changes.changelistsEnabled },
            { kind: 'check', path: 'changes.createChangelistsAutomatically', label: tr('Create changelists automatically', '自动创建变更列表'), enabled: (s) => stagingOff(s) && s.changes.changelistsEnabled, comment: tr('Conflicting cherry-picks and reverts get a temporary changelist', '拣选或还原遇到冲突时，使用临时变更列表') },
            {
              kind: 'radio', path: 'changes.deleteEmptyInactiveList', label: tr('When an empty changelist becomes inactive:', '空的变更列表变为非活动时：'), enabled: (s) => stagingOff(s) && s.changes.changelistsEnabled,
              options: [{ value: 'ask', label: tr('Show options', '显示选项') }, { value: 'yes', label: tr('Remove silently', '直接移除') }, { value: 'no', label: tr('Do nothing', '不处理') }],
            },
          ],
        },
        {
          title: tr('Changes view', '更改视图'),
          fields: [
            { kind: 'check', path: 'changes.groupByDirectory', label: tr('Group by directory', '按目录分组') },
            { kind: 'check', path: 'changes.groupByRepository', label: tr('Group by repository', '按仓库分组') },
            { kind: 'check', path: 'changes.showIgnored', label: tr('Show ignored files', '显示已忽略的文件') },
          ],
        },
      ],
    },
    {
      id: 'commit', title: tr('Commit', '提交'), parent: vcs,
      groups: [
        {
          fields: [
            { kind: 'check', path: 'commit.clearInitialMessage', label: tr('Clear initial commit message', '清空初始提交消息') },
            { kind: 'check', path: 'commit.forceNonEmptyMessage', label: tr('Force non-empty commit messages', '强制提交消息非空') },
            { kind: 'check', path: 'ui.commit.showMargin', label: tr('Show right margin', '显示右边距线') },
            { kind: 'check', path: 'ui.commit.wrapOnTyping', label: tr('Wrap when typing reaches right margin', '输入到达右边距时换行') },
            { kind: 'number', path: 'commit.recentMessagesLimit', label: tr('Commit message history size:', '提交消息历史条数：'), min: 1, max: 500 },
          ],
        },
        {
          title: tr('Commit message inspections', '提交消息检查'),
          fields: [
            { kind: 'check', path: 'commit.checkBlankLine', label: tr('Blank line between subject and body', '主题与正文之间空一行') },
            { kind: 'checkNumber', path: 'commit.checkSubjectLimit', number: 'commit.subjectLimit', label: tr('Limit subject line to {0} characters', '主题行不超过 {0} 个字符'), min: 1, max: 500 },
            { kind: 'checkNumber', path: 'commit.checkBodyLimit', number: 'commit.bodyLimit', label: tr('Limit body line to {0} characters', '正文行不超过 {0} 个字符'), min: 1, max: 500 },
          ],
        },
        {
          title: tr('Commit Checks', '提交检查'),
          fields: [
            { kind: 'check', path: 'commit.checkTodo', label: tr('Check TODO', '检查 TODO') },
            { kind: 'check', path: 'commit.checkConflictMarkers', label: tr('Check for conflict markers', '检查冲突标记') },
            { kind: 'check', path: 'git.runHooks', label: tr('Run Git hooks', '运行 Git 钩子') },
          ],
        },
        {
          title: tr('Signature', '签名'),
          fields: [
            { kind: 'check', path: 'commit.signOff', label: tr('Sign-off commit', '提交时附加 Signed-off-by') },
            { kind: 'check', path: 'commit.gpgSign', label: tr('Sign commits with GPG key', '使用 GPG 密钥签名提交') },
            { kind: 'text', path: 'commit.gpgKey', label: tr('GPG key:', 'GPG 密钥：'), indent: true, mono: true, enabled: (s) => s.commit.gpgSign, placeholder: tr('Default key from Git config', '使用 Git 配置中的默认密钥') },
          ],
        },
      ],
    },
    {
      id: 'confirmation', title: tr('Confirmation', '确认'), parent: vcs,
      groups: [
        { title: tr("Don't ask again", '不再询问'), fields: [{ kind: 'custom', label: tr('Remembered answers', '已记住的选择'), component: ConfirmationsField }] },
      ],
    },
    {
      id: 'shelf', title: tr('Shelf', '搁置'), parent: vcs,
      groups: [
        {
          fields: [
            { kind: 'check', path: 'git.combinedStashesAndShelves', label: tr('Combine stashes and shelves in one tab', '在同一标签中显示贮藏与搁置') },
            {
              kind: 'radio', path: 'git.saveChangesPolicy', label: tr('Clean working tree using:', '清理工作树的方式：'), options: [{ value: 'shelve', label: tr('Shelve', '搁置') }, { value: 'stash', label: tr('Stash', '贮藏') }],
              comment: tr('Used to save local changes before update, rebase and checkout', '更新、变基、检出之前用于保存本地更改'),
            },
            { kind: 'check', path: 'ui.shelf.removeApplied', label: tr('Remove successfully applied files from the shelf', '从搁置中移除成功应用的文件') },
            { kind: 'custom', label: tr('Shelves location:', '搁置位置：'), component: ShelfLocationField },
          ],
        },
      ],
    },
    {
      id: 'git', title: 'Git', parent: vcs,
      groups: [
        { fields: [{ kind: 'custom', label: tr('Path to Git executable:', 'Git 可执行文件路径：'), component: GitExecutableField, paths: ['git.executable'] }] },
        {
          title: tr('Commit', '提交'),
          fields: [
            { kind: 'check', path: 'git.stagingAreaEnabled', label: tr('Enable staging area', '启用暂存区'), comment: tr('This will disable changelists support', '启用后将停用变更列表') },
            { kind: 'check', path: 'git.warnAboutCrlf', label: tr('Warn if CRLF line separators are about to be committed', '提交 CRLF 换行符前发出警告') },
            { kind: 'check', path: 'git.warnAboutDetachedHead', label: tr('Warn when committing in detached HEAD or during rebase', '在游离的 HEAD 或变基过程中提交时发出警告') },
            { kind: 'checkNumber', path: 'git.warnAboutLargeFiles', number: 'git.largeFileLimitMb', label: tr('Warn when committing files larger than {0} MB', '提交大于 {0} MB 的文件时发出警告'), min: 1, max: 100000 },
            { kind: 'check', path: 'git.warnAboutBadFileNames', label: tr('Warn when committing files with names that might cause issues on other systems', '提交在其他系统上可能有问题的文件名时发出警告') },
            { kind: 'check', path: 'git.cherryPickAddSuffix', label: tr("Add the 'cherry-picked from <hash>' suffix when picking commits pushed to protected branches", '拣选已推送到受保护分支的提交时添加 “cherry-picked from <hash>” 后缀') },
          ],
        },
        {
          title: tr('Push', '推送'),
          fields: [
            { kind: 'check', path: 'git.autoUpdateIfPushRejected', label: tr('Auto-update if push of the current branch was rejected', '当前分支推送被拒绝时自动更新') },
            { kind: 'check', path: 'git.previewPushOnCommitAndPush', label: tr('Show Push dialog for Commit and Push', '“提交并推送”时显示推送对话框') },
            { kind: 'check', path: 'git.previewPushProtectedOnly', indent: true, label: tr('Show Push dialog only when committing to protected branches', '仅在提交到受保护分支时显示'), enabled: (s) => s.git.previewPushOnCommitAndPush },
            { kind: 'custom', label: tr('Protected branches:', '受保护的分支：'), component: ProtectedBranchesField, paths: ['git.protectedBranches'] },
            { kind: 'select', path: 'git.pushTags', label: tr('Push tags:', '推送标签：'), options: [{ value: 'none', label: tr('None', '不推送') }, { value: 'all', label: tr('All', '全部') }, { value: 'followTags', label: tr('Current Branch', '当前分支') }] },
          ],
        },
        {
          title: tr('Update', '更新'),
          fields: [
            { kind: 'radio', path: 'git.updateMethod', label: tr('Update method:', '更新方式：'), options: [{ value: 'merge', label: tr('Merge', '合并') }, { value: 'rebase', label: tr('Rebase', '变基') }] },
            { kind: 'radio', path: 'git.saveChangesPolicy', label: tr('Clean working tree using:', '清理工作树的方式：'), options: [{ value: 'stash', label: tr('Stash', '贮藏') }, { value: 'shelve', label: tr('Shelve', '搁置') }] },
            { kind: 'custom', label: tr('Filter "Update Project" information by paths:', '按路径过滤“更新项目”信息：'), component: UpdatePathsField, paths: ['ui.sync.updatePaths'] },
            { kind: 'checkNumber', path: 'git.autoFetch', number: 'git.autoFetchIntervalMinutes', label: tr('Fetch remote changes automatically every {0} minutes', '每 {0} 分钟自动获取远端更改'), min: 1, max: 1440 },
            {
              kind: 'check', path: 'ui.sync.checkIncoming', label: tr('Check remote for incoming changes', '检查远端是否有传入的更改'), enabled: (s) => !s.git.autoFetch,
              comment: tr('Runs git ls-remote every 20 minutes. Not needed while changes are fetched automatically', '每 20 分钟执行一次 git ls-remote；自动获取开启时不需要'),
            },
            { kind: 'check', path: 'git.fetchPrune', label: tr('Remove deleted remote branches on fetch', '获取时移除远端已删除的分支') },
            { kind: 'select', path: 'git.fetchTagsMode', label: tr('Fetch tags:', '获取标签：'), options: [{ value: '', label: tr('Auto', '自动') }, { value: '--prune-tags', label: tr('Sync', '同步') }, { value: '--tags', label: tr('Always', '始终') }, { value: '--no-tags', label: tr('Never', '从不') }] },
            { kind: 'check', path: 'git.syncBranches', label: tr('Execute branch operations on all roots', '对所有根执行分支操作') },
            { kind: 'check', path: 'git.useCredentialHelper', label: tr('Use credential helper', '使用凭据助手') },
          ],
        },
      ],
    },
    {
      id: 'log', title: tr('Log', '日志'), parent: vcs,
      groups: [
        {
          title: tr('References', '引用'),
          fields: [
            { kind: 'check', path: 'log.compactReferences', label: tr('Show only the first reference for a commit in the table', '表格中每个提交只显示第一个引用') },
            { kind: 'check', path: 'log.showRefNames', label: tr('Show tag names in the table', '在表格中显示标签名称') },
            { kind: 'check', path: 'log.labelsOnLeft', label: tr('Show references on the left of commit message', '引用显示在提交消息左侧') },
          ],
        },
        {
          title: tr('Table', '表格'),
          fields: [
            { kind: 'custom', label: tr('Visible columns:', '可见的列：'), component: ColumnsField, paths: ['log.columns'], keywords: [tr('Author Hash Date', '作者 哈希 日期')] },
            { kind: 'check', path: 'log.showCommitTimestamp', label: tr('Show the time when the change was committed rather than authored', '显示提交时间而不是创作时间') },
            { kind: 'check', path: 'log.showLongEdges', label: tr('Show long edges', '显示长连线') },
            { kind: 'select', path: 'log.sort', label: tr('IntelliSort:', '智能排序：'), options: [{ value: 'off', label: tr('Off', '关闭') }, { value: 'bek', label: tr('Standard', '标准') }, { value: 'linear', label: tr('Linear', '线性') }] },
            { kind: 'select', path: 'log.branchClickAction', label: tr('Single click on a branch:', '单击分支时：'), options: [{ value: 'navigate', label: tr('Navigate log to branch head', '定位到分支头') }, { value: 'filter', label: tr('Update branch filter', '更新分支过滤') }, { value: 'none', label: tr('Do nothing', '不处理') }] },
          ],
        },
        {
          title: tr('Highlight', '高亮'),
          fields: [
            { kind: 'check', path: 'log.highlightMyCommits', label: tr('My commits', '我的提交') },
            { kind: 'check', path: 'log.highlightMergeCommits', label: tr('Merge commits', '合并提交') },
            { kind: 'check', path: 'log.highlightCurrentBranch', label: tr('Current branch', '当前分支') },
            { kind: 'check', path: 'log.highlightCherryPicked', label: tr('Not cherry-picked commits', '未拣选的提交') },
          ],
        },
        {
          title: tr('Panels', '面板'),
          fields: [
            { kind: 'check', path: 'log.showBranchesPanel', label: tr('Show Git branches', '显示 Git 分支') },
            { kind: 'check', path: 'log.showDetails', label: tr('Show commit details', '显示提交详情') },
            { kind: 'check', path: 'log.showDiffPreview', label: tr('Show the diff preview panel', '显示差异预览面板') },
            { kind: 'check', path: 'ui.log.diffPreviewRight', indent: true, label: tr('Place it on the right', '显示在右侧'), enabled: (s) => s.log.showDiffPreview },
            { kind: 'check', path: 'log.showChangesFromParents', label: tr('Display changes to each merged commit separately', '分别显示相对每个父提交的更改') },
          ],
        },
        {
          title: tr('File History', '文件历史'),
          fields: [
            { kind: 'check', path: 'ui.vcs.history.showDetails', label: tr('Display details panel', '显示详情面板') },
            { kind: 'check', path: 'ui.vcs.history.showDiffPreview', label: tr('Show the diff preview panel', '显示差异预览面板') },
            { kind: 'check', path: 'ui.vcs.history.diffPreviewAtBottom', indent: true, label: tr('Place it at the bottom', '显示在底部'), enabled: (s) => (s.ui['vcs.history.showDiffPreview'] ?? true) !== false },
          ],
        },
      ],
    },
    {
      id: 'diff', title: tr('Diff & Merge', '差异与合并'),
      groups: [
        {
          title: tr('Diff', '差异'),
          fields: [
            { kind: 'select', path: 'diff.viewer', label: tr('Default viewer:', '默认查看器：'), options: [{ value: 'side', label: tr('Side-by-side viewer', '并排查看器') }, { value: 'unified', label: tr('Unified viewer', '统一查看器') }] },
            {
              kind: 'select', path: 'diff.ignorePolicy', label: tr('Whitespace:', '空白：'),
              options: [{ value: 'default', label: tr('Do not ignore', '不忽略') }, { value: 'trim', label: tr('Trim whitespaces', '忽略行首尾空白') }, { value: 'ignoreWhitespace', label: tr('Ignore whitespaces', '忽略空白') }, { value: 'ignoreWhitespaceEmptyLines', label: tr('Ignore whitespaces and empty lines', '忽略空白和空行') }],
            },
            {
              kind: 'select', path: 'diff.highlightPolicy', label: tr('Highlighting:', '高亮方式：'),
              options: [{ value: 'words', label: tr('Highlight words', '高亮单词') }, { value: 'lines', label: tr('Highlight lines', '高亮行') }, { value: 'split', label: tr('Highlight split changes', '高亮拆分的更改') }, { value: 'chars', label: tr('Highlight characters', '高亮字符') }, { value: 'none', label: tr('Do not highlight', '不高亮') }],
            },
            { kind: 'check', path: 'diff.syncScroll', label: tr('Synchronize scrolling', '同步滚动') },
            { kind: 'check', path: 'diff.alignChanges', label: tr('Align changes in side-by-side viewer', '在并排查看器中对齐更改') },
            { kind: 'check', path: 'diff.collapseUnchanged', label: tr('Collapse unchanged fragments', '折叠未更改的片段') },
            { kind: 'number', path: 'diff.contextLines', label: tr('Context lines:', '上下文行数：'), min: 0, max: 100, enabled: (s) => s.diff.collapseUnchanged },
            { kind: 'check', path: 'diff.goToNextFile', label: tr('Go to the next file after reaching last change', '到达最后一处更改后转到下一个文件') },
          ],
        },
        {
          title: tr('Editor', '编辑器'),
          fields: [
            { kind: 'check', path: 'diff.showLineNumbers', label: tr('Show line numbers', '显示行号') },
            { kind: 'check', path: 'diff.showWhitespaces', label: tr('Show whitespaces', '显示空白字符') },
            { kind: 'check', path: 'diff.softWraps', label: tr('Use soft wraps', '自动换行') },
          ],
        },
        { title: tr('Merge', '合并'), fields: [{ kind: 'check', path: 'diff.autoApplyNonConflicted', label: tr('Automatically apply non-conflicting changes', '自动应用无冲突的更改') }] },
      ],
    },
  ];
  return pages.map((p) => ({ ...p, path: [tr('Settings', '设置'), p.parent, p.title].filter(Boolean).join(' › ') }));
}
