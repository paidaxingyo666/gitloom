import { useEffect, useState } from 'react';
import { rpc, toRpcError } from '@/api/client';
import type { GitInfo } from '@/api/contract';
import { pickDirectory, pickFile } from '@/app/pickers';
import { displayPath, joinPath, samePath } from '@/app/paths';
import { COLUMN_IDS, columnTitle } from '@/features/log/columns';
import { pathsText } from '@/features/log/filterPopups';
import { pathText, type PathValue } from '@/features/log/filters';
import { choosePaths } from '@/features/log/PathTreeDialog';
import { tr } from '@/i18n';
import { isWindows } from '@/platform';
import { useProject } from '@/state/project';
import { useSettings } from '@/state/settings';
import { Button, Checkbox, EmptyState, Icon, IconButton, Spinner, TextField, Toolbar, cx } from '@/ui';
import { getPath, setDraft, setError, useDraft } from './draft';
import { parsePatterns } from './patterns';

// ── Git 可执行文件 ──

export function GitExecutableField() {
  const path = useDraft((s) => s.draft.git.executable);
  const [auto, setAuto] = useState<GitInfo | null>(null);
  const [result, setResult] = useState<GitInfo | 'testing' | null>(null);
  useEffect(() => void rpc('app.testGit', { path: '' }).then(setAuto, () => {}), []);
  const test = async () => {
    setResult('testing');
    try {
      setResult(await rpc('app.testGit', { path }));
    } catch (e) {
      setResult({ path, version: '', ok: false, tooOld: false, error: toRpcError(e).message });
    }
  };
  const change = (v: string) => {
    setDraft('git.executable', v.trim());
    setResult(null);
  };
  const browse = async () => {
    const f = await pickFile({
      title: tr('Select Git Executable', '选择 Git 可执行文件'),
      defaultPath: path || auto?.path,
      filters: isWindows ? [{ name: 'Git', extensions: ['exe', 'cmd', 'bat'] }] : undefined,
    });
    if (f) change(f);
  };
  return (
    <div className="set-git">
      <div className="set-inline">
        <TextField
          mono
          value={path}
          onChange={change}
          style={{ flex: 1 }}
          placeholder={auto ? (auto.path ? tr(`Auto-detected: ${displayPath(auto.path)}`, `自动检测：${displayPath(auto.path)}`) : tr('Git is not installed', '未安装 Git')) : tr('Detecting…', '正在检测…')}
          suffix={<IconButton size="inline" icon="folder" text={tr('Browse…', '浏览…')} onClick={() => void browse()} />}
          aria-label={tr('Path to Git executable:', 'Git 可执行文件路径：')}
        />
        <Button onClick={() => void test()} disabled={result === 'testing'}>{tr('Test', '测试')}</Button>
      </div>
      <div className="set-test" role="status">
        {result === 'testing' ? (
          <><Spinner /> {tr('Identifying Git version…', '正在识别 Git 版本…')}</>
        ) : result?.ok && !result.tooOld ? (
          <><Icon name="statusSuccess" /> {tr(`Git version is ${result.version}`, `Git 版本为 ${result.version}`)}</>
        ) : result ? (
          <span className="set-error">
            {result.tooOld
              ? tr(`Git ${result.version} is not supported. At least 2.19 is required`, `不支持 Git ${result.version}，至少需要 2.19`)
              : (result.error ?? tr('Cannot identify Git version', '无法识别 Git 版本'))}
          </span>
        ) : null}
      </div>
    </div>
  );
}

// ── 受保护分支 ──

export function ProtectedBranchesField() {
  const list = useDraft((s) => s.draft.git.protectedBranches);
  const [text, setText] = useState(list.join('; '));
  const { invalid } = parsePatterns(text);
  const error = invalid && tr(`Invalid regular expression: ${invalid}`, `无效的正则表达式：${invalid}`);
  return (
    <TextField
      mono
      value={text}
      width="100%"
      error={error}
      aria-label={tr('Protected branches:', '受保护的分支：')}
      onChange={(v) => {
        setText(v);
        const p = parsePatterns(v);
        setError('git.protectedBranches', p.invalid && 'invalid');
        if (!p.invalid) setDraft('git.protectedBranches', p.list);
      }}
    />
  );
}

// ── 更新信息的路径过滤 ──

export function UpdatePathsField() {
  const all = useDraft((s) => (getPath(s.draft, 'ui.sync.updatePaths') as PathValue[] | null) ?? NO_PATHS);
  const repos = useProject((s) => s.repos);
  const here = all.filter((p) => repos.some((r) => r.root === p.root));
  // 其他项目保存的路径原样保留。
  const save = (list: PathValue[]) => setDraft('ui.sync.updatePaths', [...all.filter((p) => !here.includes(p)), ...list]);
  const pick = async () => {
    const list = await choosePaths(here);
    if (list) save(list);
  };
  return (
    <div className="set-inline">
      <Button disabled={!repos.length} tooltip={here.map((p) => pathText(p, repos)).join('\n') || undefined} onClick={() => void pick()}>
        {here.length ? pathsText(here, repos, 40) : tr('All', '全部')}
      </Button>
      {here.length > 0 && <IconButton icon="closeSmall" text={tr('Clear', '清除')} onClick={() => save([])} />}
    </div>
  );
}
const NO_PATHS: PathValue[] = [];

// ── 日志列 ──

export function ColumnsField() {
  const columns = useDraft((s) => s.draft.log.columns);
  // 已显示的列保持用户在日志里拖出来的次序，新列按默认次序插入；主题列始终可见。
  const toggle = (id: string, on: boolean) => {
    if (!on) return setDraft('log.columns', columns.filter((c) => c !== id));
    const order = COLUMN_IDS as readonly string[];
    const at = columns.findIndex((c) => order.indexOf(c) > order.indexOf(id));
    setDraft('log.columns', at < 0 ? [...columns, id] : [...columns.slice(0, at), id, ...columns.slice(at)]);
  };
  return (
    <div className="set-inline">
      {COLUMN_IDS.filter((id) => id !== 'subject').map((id) => (
        <Checkbox key={id} checked={columns.includes(id)} onChange={(v) => toggle(id, v)}>{columnTitle(id)}</Checkbox>
      ))}
    </div>
  );
}

// ── “不再询问” ──

/** 各功能自己保存的“不再提示”；统一前缀的 doNotAsk.* 不在此列。 */
const OTHER_ANSWERS = ['sync.updateDontAsk', 'sync.autoFetchSuggested', 'annotate.hideShallowWarning'];
const isAnswer = (k: string) => k.startsWith('doNotAsk.') || OTHER_ANSWERS.includes(k) || k.startsWith('ignoredRoots:');

export function ConfirmationsField() {
  const ui = useSettings((s) => s.ui);
  const forget = useDraft((s) => s.forget);
  const saved = Object.keys(ui).filter((k) => isAnswer(k) && ui[k] != null);
  const count = saved.filter((k) => !forget.includes(k)).length;
  const reset = () => useDraft.setState({ forget: saved });
  return (
    <div className="set-inline">
      <span>{count ? tr(`${count} remembered ${count === 1 ? 'answer' : 'answers'}`, `已记住 ${count} 个选择`) : tr('No remembered answers', '没有已记住的选择')}</span>
      <Button onClick={reset} disabled={!count}>{tr('Ask Again', '重新询问')}</Button>
    </div>
  );
}

// ── 目录映射 ──

export function MappingsPage() {
  const project = useProject((s) => s.project);
  const m = useDraft((s) => s.mappings);
  const [selected, setSelected] = useState<string | null>(null);
  if (!project || !m)
    return <EmptyState lines={[tr('Open a project to configure directory mappings', '打开项目后才能配置目录映射')]} />;

  const auto = m.auto;
  const invalid = project.invalidRoots ?? [];
  const unregistered = [...new Set([...(project.unregisteredRoots ?? []), ...(auto ? [] : project.roots)])].filter((r) => !m.roots.some((x) => samePath(x, r)));
  const update = (p: Partial<typeof m>) => useDraft.setState({ mappings: { ...m, ...p } });
  const show = (r: string) => {
    if (samePath(r, project.path)) return '<Project>';
    const prefix = joinPath(project.path, '');
    return samePath(r.slice(0, prefix.length), prefix) && r.length > prefix.length ? `<Project>${r.slice(prefix.length - 1)}` : displayPath(r);
  };
  const add = async () => {
    if (selected && unregistered.includes(selected)) return update({ auto: false, roots: [...m.roots, selected] });
    const d = await pickDirectory({ title: tr('Add VCS Directory Mapping', '添加 VCS 目录映射'), defaultPath: project.path });
    if (d && !m.roots.some((r) => samePath(r, d))) update({ auto: false, roots: [...m.roots, d] });
  };
  const edit = async () => {
    const d = selected && (await pickDirectory({ title: tr('Edit VCS Directory Mapping', '编辑 VCS 目录映射'), defaultPath: selected }));
    if (d && !m.roots.some((r) => samePath(r, d))) {
      update({ auto: false, roots: m.roots.map((r) => (r === selected ? d : r)) });
      setSelected(d);
    }
  };
  const remove = () => {
    const i = m.roots.indexOf(selected!);
    const roots = m.roots.filter((r) => r !== selected);
    update({ auto: false, roots });
    setSelected(roots[Math.min(i, roots.length - 1)] ?? null);
  };
  const registered = !!selected && m.roots.includes(selected);
  const rows = [...m.roots, ...unregistered];
  const move = (d: number) => setSelected(rows[Math.max(0, Math.min(rows.length - 1, rows.indexOf(selected ?? '') + d))] ?? null);

  const row = (r: string, extra?: string) => (
    <div key={r} role="option" aria-selected={selected === r} className={cx('set-map-row', selected === r && 'selected', extra)} onMouseDown={() => setSelected(r)} onDoubleClick={() => (m.roots.includes(r) ? void edit() : void add())}>
      <Icon name="folder" />
      <span className="ellipsis" title={displayPath(r)}>{show(r)}</span>
      <span className="set-map-vcs">{extra === 'invalid' ? tr('Git (not found)', 'Git（未找到）') : 'Git'}</span>
    </div>
  );
  return (
    <div className="set-map">
      <Toolbar
        label={tr('Directory Mappings', '目录映射')}
        items={[
          { icon: 'add', text: tr('Add', '添加'), run: () => void add() },
          { icon: 'remove', text: tr('Remove', '移除'), disabled: !registered, run: remove },
          { icon: 'edit', text: tr('Edit', '编辑'), disabled: !registered, run: () => void edit() },
        ]}
      />
      <div
        className="set-map-list"
        role="listbox"
        tabIndex={0}
        aria-label={tr('Directory Mappings', '目录映射')}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') move(e.key === 'ArrowDown' ? 1 : -1);
          else if ((e.key === 'Delete' || e.key === 'Backspace') && registered) remove();
          else return;
          e.preventDefault();
        }}
      >
        <div className="set-map-head"><span>{tr('Directory', '目录')}</span><span className="set-map-vcs">VCS</span></div>
        {m.roots.map((r) => row(r, invalid.includes(r) ? 'invalid' : undefined))}
        {!!unregistered.length && <div className="set-map-sub">{tr('Unregistered roots:', '未登记的根：')}</div>}
        {unregistered.map((r) => row(r, 'unregistered'))}
      </div>
      <Checkbox checked={auto} onChange={(v) => update(v ? { auto: true, roots: project.manualRoots ? m.roots : project.roots } : { auto: false })} comment={tr('Newly created Git roots inside the project are detected and added automatically', '自动发现并添加项目中新建的 Git 根')}>
        {tr('Enable automatic mapping detection', '启用自动检测映射')}
      </Checkbox>
    </div>
  );
}
