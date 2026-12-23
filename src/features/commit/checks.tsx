/** 提交前检查：弹框类（未解决冲突、合并遗漏、CRLF、身份）与列在面板中的失败项。规则见规格第 6 节。 */
import { useState } from 'react';
import { rpc } from '@/api/client';
import type { CommitItem, CommitOptions, CommitWarning, FileId, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { isWindows } from '@/platform';
import { openDialog, type DialogProps } from '@/state/dialogs';
import { notify, notifyError } from '@/state/notifications';
import { getRepo } from '@/state/project';
import { getSettings, patchSettings } from '@/state/settings';
import { Button, Checkbox, Dialog, Icon, TextField, confirm, messageBox } from '@/ui';
import { isCurrentProject } from './common';
import { useCommitInfo } from './message';

/** 列在提交面板中的失败项，可用“仍然提交”跳过。 */
export interface CheckFailure {
  id: string;
  text: string;
  link?: { text: string; url: string };
  /** 可点击定位的文件。 */
  files?: (FileId & { line?: number; note?: string })[];
}

type Of<K extends CommitWarning['kind']> = Extract<CommitWarning, { kind: K }>;
const find = <K extends CommitWarning['kind']>(list: CommitWarning[], kind: K) => list.find((w) => w.kind === kind) as Of<K> | undefined;
const names = (files: readonly FileId[], max = 5) => files.slice(0, max).map((f) => f.path).join(', ') + (files.length > max ? ', …' : '');
const reponame = (root: Root) => getRepo(root)?.name ?? root;

export const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** 把警告转换成面板里的文字；弹框类的不在此列。 */
export function toFailures(warnings: readonly CommitWarning[]): CheckFailure[] {
  const out: CheckFailure[] = [];
  for (const w of warnings) {
    if (w.kind === 'detachedHead') {
      const n = reponame(w.root);
      out.push(
        w.rebasing
          ? {
              id: `rebase:${w.root}`,
              text: tr(`Rebase in progress in the repository: ${n}. Committing during rebase may lead to the commit loss.`, `仓库正在变基：${n}。在变基期间提交可能导致提交丢失。`),
              link: { text: tr('More about Git rebase', '详细了解 Git 变基'), url: 'https://git-scm.com/docs/git-rebase' },
            }
          : {
              id: `detached:${w.root}`,
              text: tr(`The repository is in the detached HEAD state: ${n}`, `仓库处于游离的 HEAD 状态：${n}`),
              link: { text: tr('More about detached HEAD', '详细了解游离的 HEAD'), url: 'https://git-scm.com/docs/git-checkout#_detached_head' },
            },
      );
    } else if (w.kind === 'largeFiles') {
      const mb = (w.files.reduce((n, f) => n + f.size, 0) / 1024 / 1024).toFixed(1);
      const n = w.files.length;
      out.push({
        id: 'large',
        text: tr(
          `You are about to commit a large file into the repository: ${n} ${n === 1 ? 'file' : 'files'} with the total size of ${mb}MB.\nIt is not recommended to store large files in a Git repository. Consider using Git LFS.`,
          `即将向仓库提交大文件：${n} 个文件，总大小 ${mb}MB。\n不建议在 Git 仓库中存储大文件，请考虑使用 Git LFS。`,
        ),
        files: w.files.map((f) => ({ root: f.root, path: f.path, note: `${(f.size / 1024 / 1024).toFixed(1)} MB` })),
      });
    } else if (w.kind === 'badFileNames') {
      const reserved = w.files.filter((f) => f.path.split('/').some((p) => RESERVED_NAME.test(p)));
      const chars = w.files.filter((f) => !reserved.includes(f));
      if (reserved.length)
        out.push({
          id: 'reserved',
          text: tr(
            `Some files use reserved names that are not allowed on Windows: '${names(reserved)}'.\nIf you commit, it will not be possible to check out the Git repository on Windows.`,
            `部分文件使用了 Windows 不允许的保留名称：“${names(reserved)}”。\n如果提交，将无法在 Windows 上检出该 Git 仓库。`,
          ),
          files: reserved,
        });
      if (chars.length)
        out.push({
          id: 'chars',
          text: tr(
            `Some of the file names contain characters that are not allowed on Windows: '${names(chars)}'.\nIf you commit, it might not be possible to check out the Git repository on Windows.`,
            `部分文件名包含 Windows 不允许的字符：“${names(chars)}”。\n如果提交，可能无法在 Windows 上检出该 Git 仓库。`,
          ),
          files: chars,
        });
    } else if (w.kind === 'multipleChangelists') {
      out.push({ id: 'lists', text: tr('Multiple changelists are selected for commit', '选择了多个变更列表进行提交') });
    } else if (w.kind === 'conflictMarkers') {
      out.push({ id: 'markers', text: tr('Files contain conflict markers', '文件中包含冲突标记'), files: w.files });
    } else if (w.kind === 'todo') {
      const n = w.items.length;
      out.push({ id: 'todo', text: n === 1 ? tr('1 TODO item was added', '新增了 1 个 TODO 项') : tr(`${n} TODO items were added`, `新增了 ${n} 个 TODO 项`), files: w.items.map((i) => ({ root: i.root, path: i.path, line: i.line - 1, note: i.text.trim() })) });
    }
  }
  return out;
}

// ── 弹框 ──

export const showUnresolved = () =>
  messageBox({ title: tr('Unresolved Conflicts', '未解决的冲突'), message: tr('Cannot commit changes due to unresolved conflicts.', '由于存在未解决的冲突，无法提交更改。'), type: 'error' });

async function confirmExcluded(files: readonly FileId[]): Promise<boolean> {
  const r = await confirm({
    title: tr('Changes Excluded from Merge Commit', '从合并提交中排除的更改'),
    message: (
      <>
        {tr('Are you sure you want to exclude these changed files from merge commit?', '确定要从合并提交中排除这些已更改的文件吗？')}
        <div className="cmt-file-list">
          {files.map((f) => (
            <div key={`${f.root}\u0000${f.path}`}>{f.path}</div>
          ))}
        </div>
      </>
    ),
    okText: tr('Commit Anyway', '仍然提交'),
    type: 'warning',
  });
  return !!r;
}

function CrlfDialog({ close }: DialogProps<{ fix: boolean; dontWarn: boolean }>) {
  const [dontWarn, setDontWarn] = useState(false);
  const value = isWindows ? 'true' : 'input';
  const command = `git config --global core.autocrlf ${value}`;
  // 默认焦点在“取消”上，因此自绘底部。
  const cancel = (
    <Button key="cancel" data-default variant="primary" autoFocus onClick={() => close()}>
      {tr('Cancel', '取消')}
    </Button>
  );
  const asIs = (
    <Button key="asis" onClick={() => close({ fix: false, dontWarn })}>
      {tr('Commit As Is', '按原样提交')}
    </Button>
  );
  const fix = (
    <Button key="fix" onClick={() => close({ fix: true, dontWarn: false })}>
      {tr('Fix and Commit', '修复并提交')}
    </Button>
  );
  return (
    <Dialog
      title={tr('Line Separators Warning', '行分隔符警告')}
      width={560}
      onCancel={() => close()}
      footer={
        <div className="dlg-footer">
          <span className="dlg-footer-gap" />
          {isWindows ? [fix, asIs, cancel] : [cancel, asIs, fix]}
        </div>
      }
    >
      <div className="cmt-warn">
        <Icon name="dialogWarning" size={32} />
        <div>
          <p>
            {tr(
              `You are about to commit CRLF line separators to the Git repository. It is recommended to set the core.autocrlf Git attribute to ${value} to avoid line separator issues.`,
              `即将向 Git 仓库提交 CRLF 行分隔符。建议将 Git 属性 core.autocrlf 设置为 ${value}，以避免行分隔符问题。`,
            )}
          </p>
          <p>
            {tr('If you choose Fix and Commit, ', '如果选择“修复并提交”，将执行 ')}
            <code className="mono selectable">{command}</code>
            {tr(" will be executed. If you choose Commit As Is, the config value won't be changed.", '。如果选择“按原样提交”，则不会更改该配置。')}
          </p>
          <Checkbox checked={dontWarn} onChange={setDontWarn}>
            {tr("Don't warn again", '不再警告')}
          </Checkbox>
        </div>
      </div>
    </Dialog>
  );
}

async function handleCrlf(files: readonly FileId[]): Promise<boolean> {
  const r = await openDialog(CrlfDialog, {});
  if (!r) {
    notify({ type: 'warning', content: tr('You are about to commit CRLF line separators to the Git repository', '即将向 Git 仓库提交 CRLF 行分隔符') });
    return false;
  }
  try {
    if (r.fix) await rpc('commit.fixCrlf', { global: true, roots: [...new Set(files.map((f) => f.root))], value: isWindows ? 'true' : 'input' });
    else if (r.dontWarn) await patchSettings({ git: { warnAboutCrlf: false } });
    return true;
  } catch (e) {
    notifyError(tr('Could not set core.autocrlf', '无法设置 core.autocrlf'), e);
    return false;
  }
}

const GLOBALLY = 'commit.setUserNameGlobally';

function IdentityDialog({ initial, globally, close }: DialogProps<{ name: string; email: string; global: boolean }> & { initial: { name: string; email: string }; globally: boolean }) {
  const [name, setName] = useState(initial.name);
  const [email, setEmail] = useState(initial.email);
  const [global, setGlobal] = useState(globally);
  const [touched, setTouched] = useState(false);
  const empty = !name.trim() || !email.trim();
  const error = empty ? tr('You need to specify username and email for Git', '需要为 Git 指定用户名和电子邮件') : !email.includes('@') ? tr("The email address must contain the '@' symbol", '电子邮件地址必须包含“@”符号') : undefined;
  return (
    <Dialog
      title={tr('Git User Name Is Not Defined', '未定义 Git 用户名')}
      width={460}
      okText={tr('Set and Commit', '设置并提交')}
      okDisabled={!!error}
      okTooltip={error}
      onOk={() => close({ name: name.trim(), email: email.trim(), global })}
    >
      <div className="cmt-form">
        <label>
          <span>{tr('Name:', '名称：')}</span>
          <TextField value={name} onChange={setName} autoFocus />
        </label>
        <label>
          <span>{tr('E-mail:', '电子邮件：')}</span>
          <TextField value={email} onChange={(v) => (setTouched(true), setEmail(v))} error={touched && !!email.trim() && !email.includes('@') ? error : undefined} />
        </label>
        <Checkbox checked={global} onChange={setGlobal}>
          {tr('Set properties globally', '全局设置属性')}
        </Checkbox>
      </div>
    </Dialog>
  );
}

async function handleIdentity(roots: Root[]): Promise<boolean> {
  const known = useCommitInfo.getState().info?.roots.find((r) => r.identity)?.identity;
  const r = await openDialog(IdentityDialog, { initial: { name: known?.name ?? '', email: known?.email ?? '' }, globally: getSettings().ui[GLOBALLY] !== false });
  if (!r) return false;
  try {
    await rpc('commit.setIdentity', { roots, ...r });
    await patchSettings({ ui: { [GLOBALLY]: r.global } });
    return true;
  } catch (e) {
    notifyError(tr('Could not set user.name and user.email', '无法设置 user.name 和 user.email'), e);
    return false;
  }
}

/**
 * passed：可以提交；failed：列在面板中，允许“仍然提交”；stopped：用户取消或不允许跳过，下次从头检查。
 * skipEarly 时只保留不能跳过的检查。
 */
export async function runChecks(project: string, items: CommitItem[], options: CommitOptions, o: { skipEarly: boolean; staged: boolean }): Promise<{ result: 'passed' | 'stopped' } | { result: 'failed'; failures: CheckFailure[] }> {
  const all = await rpc('commit.check', { project, items, options });
  if (!isCurrentProject(project)) return { result: 'stopped' };
  // 暂存区模式提交的就是暂存内容，与勾选有关的检查不适用。
  const warnings = o.staged ? all.filter((w) => w.kind !== 'excludedFromMerge' && w.kind !== 'multipleChangelists') : all;
  if (find(warnings, 'unresolvedConflicts')) {
    await showUnresolved();
    return { result: 'stopped' };
  }
  if (!o.skipEarly) {
    const excluded = find(warnings, 'excludedFromMerge');
    if (excluded && !(await confirmExcluded(excluded.files))) return { result: 'stopped' };
    const crlf = find(warnings, 'crlf');
    if (crlf && !(await handleCrlf(crlf.files))) return { result: 'stopped' };
    const failures = toFailures(warnings);
    if (failures.length) return { result: 'failed', failures };
  }
  const identity = find(warnings, 'noIdentity');
  if (identity && !(await handleIdentity(identity.roots))) return { result: 'stopped' };
  return { result: 'passed' };
}
