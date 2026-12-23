import { useCallback, useEffect, useState } from 'react';
import { isTauri, rpc, toRpcError } from '@/api/client';
import type { GitInfo } from '@/api/contract';
import { readClipboard } from '@/app/editing';
import { displayPath, expandHome, homeDir, isAbsolute, joinPath, splitPath } from '@/app/paths';
import { pickDirectory } from '@/app/pickers';
import { tr } from '@/i18n';
import { services } from '@/services';
import type { DialogProps } from '@/state/dialogs';
import { getSettings } from '@/state/settings';
import { ActionLink, Checkbox, ComboBox, Dialog, IconButton, Spinner, TextField } from '@/ui';
import { cloneHistory, cloneParent } from './clones';
import type { CloneRequest } from './clones';
import { directoryNameError, directoryNameFromUrl, isClipboardRepository, isValidUrl } from './url';
import './clone.css';

export function CloneDialog({ close }: DialogProps<CloneRequest>) {
  const [history] = useState(() => cloneHistory(getSettings().ui));
  const [parent] = useState(() => cloneParent(getSettings().ui) || (homeDir() ? joinPath(homeDir(), 'GitLoomProjects') : ''));
  const [url, setUrl] = useState('');
  const [dir, setDir] = useState(parent ? displayPath(joinPath(parent, '')) : '');
  /** 用户改过目录后不再随 URL 变化。 */
  const [edited, setEdited] = useState(false);
  const [shallow, setShallow] = useState(false);
  const [depth, setDepth] = useState('1');
  const [tried, setTried] = useState(false);
  const [git, setGit] = useState<GitInfo | null>(null);

  const changeUrl = useCallback(
    (v: string) => {
      setUrl(v);
      setEdited((e) => {
        if (!e) setDir(displayPath(joinPath(parent, directoryNameFromUrl(v))));
        return e;
      });
    },
    [parent],
  );

  // 浏览器读剪贴板会弹权限提示，只在桌面端预填。
  useEffect(() => {
    if (isTauri) void readClipboard().then((t) => isClipboardRepository(t) && changeUrl(t.trim()));
  }, [changeUrl]);

  useEffect(() => {
    let ok = false;
    const check = async () => {
      if (ok) return;
      setGit(null);
      try {
        const info = await rpc('app.testGit', { path: getSettings().git.executable });
        ok = info.ok;
        setGit(info);
      } catch (e) {
        setGit({ path: '', version: '', ok: false, tooOld: false, error: toRpcError(e).message });
      }
    };
    void check();
    // 用户可能刚切出去装好了 git。
    window.addEventListener('focus', check);
    return () => window.removeEventListener('focus', check);
  }, []);

  const full = expandHome(dir);
  const target = splitPath(full);
  const nameError = directoryNameError(target.name);
  const urlError = !url.trim() ? tr('Repository URL cannot be empty', '仓库地址不能为空') : !isValidUrl(url) ? tr('Repository URL is a malformed URL or non-existent directory.', '仓库地址格式不正确，或目录不存在。') : null;
  const dirError = !full
    ? tr('Directory cannot be empty', '目录不能为空')
    : !isAbsolute(full)
      ? tr('Directory must be an absolute path', '目录必须是绝对路径')
      : nameError === 'empty'
        ? tr('Specify the directory name', '请指定目录名')
        : nameError
          ? tr('Directory name contains invalid characters', '目录名包含无效字符')
          : null;
  const depthError = shallow && !/^[1-9]\d{0,8}$/.test(depth) ? tr('Depth must be a positive number', '深度必须是正整数') : null;

  const ok = () => {
    setTried(true);
    if (urlError || dirError || depthError || !git?.ok) return;
    close({ url: url.trim(), parentDir: target.parent, directoryName: target.name, ...(shallow ? { depth: Number(depth) } : null) });
  };
  const browse = async () => {
    const d = await pickDirectory({ title: tr('Select Destination Directory', '选择目标目录'), defaultPath: isAbsolute(target.parent) ? target.parent : undefined });
    if (!d) return;
    // 选中的是父目录；仓库名仍取自 URL。
    setEdited(true);
    setDir(displayPath(joinPath(d, directoryNameFromUrl(url))));
  };

  return (
    <Dialog title={tr('Clone Repository', '克隆仓库')} width={620} onOk={ok} okText={tr('Clone', '克隆')} okDisabled={!git?.ok} okTooltip={git ? undefined : tr('Checking Git version…', '正在检查 Git 版本…')}>
      <div className="clone">
        <label className="clone-label" htmlFor="clone-url">{tr('URL:', 'URL：')}</label>
        <ComboBox id="clone-url" autoFocus value={url} onChange={changeUrl} options={history} completeOnType={false} error={(tried && urlError) || undefined} placeholder="https://" />
        <label className="clone-label" htmlFor="clone-dir">{tr('Directory:', '目录：')}</label>
        <TextField
          id="clone-dir"
          value={dir}
          onChange={(v) => (setDir(v), setEdited(true))}
          error={((tried || edited) && dirError) || undefined}
          suffix={<IconButton size="inline" icon="folder" text={tr('Browse…', '浏览…')} onClick={() => void browse()} />}
        />
        <span />
        <div className="clone-shallow">
          <Checkbox checked={shallow} onChange={setShallow}>{tr('Shallow clone with a history truncated to', '浅克隆，历史截断为')}</Checkbox>
          <TextField value={depth} onChange={setDepth} disabled={!shallow} width={56} inputMode="numeric" error={depthError ?? undefined} aria-label={tr('Depth', '深度')} />
          <span>{tr('commits', '个提交')}</span>
        </div>
      </div>
      <div className="clone-status" role="status">
        {!git ? (
          <><Spinner /> {tr('Checking Git version…', '正在检查 Git 版本…')}</>
        ) : !git.ok ? (
          <>
            <span className="clone-error">{git.tooOld ? tr(`Git ${git.version} is not supported. At least 2.19 is required`, `不支持 Git ${git.version}，至少需要 2.19`) : (git.error ?? tr('Git is not installed', '未安装 Git'))}</span>
            <ActionLink onClick={() => void services.openSettings('git')}>{tr('Configure…', '配置…')}</ActionLink>
          </>
        ) : null}
      </div>
    </Dialog>
  );
}
