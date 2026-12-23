/** 设置页中的搁置存放位置，以及更改它的对话框。 */
import { useEffect, useState } from 'react';
import { rpc, toRpcError } from '@/api/client';
import type { Commands } from '@/api/contract';
import { displayPath, expandHome, isAbsolute } from '@/app/paths';
import { pickDirectory } from '@/app/pickers';
import { tr } from '@/i18n';
import { openDialog, type DialogProps } from '@/state/dialogs';
import { notifyError } from '@/state/notifications';
import { useProject } from '@/state/project';
import { useUiState } from '@/state/settings';
import { runTask } from '@/state/tasks';
import { Button, Checkbox, Dialog, IconButton, Radio, TextField, confirm } from '@/ui';
import './shelf.css';

type Location = Commands['shelf.location']['result'];

export function LocationDialog({ location, close }: DialogProps<{ dir: string | null; move: boolean }> & { location: Location }) {
  const [custom, setCustom] = useState(location.custom !== null);
  const [dir, setDir] = useState(location.custom ?? '');
  const [move, setMove] = useUiState('shelf.moveOnRelocate', false);
  const path = expandHome(dir.trim());
  // 分隔符只有补上才算“之内”，否则会误伤仅名称前缀相同的目录。
  const nested = path === location.current || ['/', '\\'].some((sep) => path.startsWith(location.current + sep));
  const error = !custom || !dir.trim() ? undefined : !isAbsolute(path) ? tr('Enter an absolute path', '请输入绝对路径') : nested ? tr('The directory is inside the current shelf directory', '该目录位于当前的搁置目录之内') : undefined;
  const browse = async () => {
    const d = await pickDirectory({ title: tr('Select a directory to store shelves in', '选择存放搁置的目录'), defaultPath: path || undefined });
    if (d) setDir(d);
  };
  return (
    <Dialog
      title={tr('Change Shelves Location', '更改搁置位置')}
      sizeKey="shelf.location"
      width={560}
      height={230}
      minHeight={220}
      okText={tr('Change Location', '更改位置')}
      okDisabled={custom && (!dir.trim() || !!error)}
      onOk={() => close({ dir: custom ? path : null, move })}
    >
      <div className="shelf-dialog" style={{ gap: 10 }}>
        <div>{tr('Store shelves in:', '搁置存放于：')}</div>
        <div className="shelf-location">
          <Radio name="shelf-location" checked={!custom} onSelect={() => setCustom(false)}>{tr('Default directory:', '默认目录：')}</Radio>
          <span className="secondary shelf-dir" title={location.defaultDir}>{displayPath(location.defaultDir)}</span>
          <Radio name="shelf-location" checked={custom} onSelect={() => setCustom(true)}>{tr('Custom directory:', '自定义目录：')}</Radio>
          <TextField value={dir} onChange={setDir} disabled={!custom} error={error} aria-label={tr('Custom directory:', '自定义目录：')} suffix={<IconButton size="inline" icon="folder" text={tr('Browse…', '浏览…')} disabled={!custom} onClick={() => void browse()} />} />
        </div>
        <Checkbox checked={move} onChange={setMove}>{tr('Move shelves to the new location', '将搁置移动到新位置')}</Checkbox>
      </div>
    </Dialog>
  );
}

async function change(project: string, location: Location): Promise<void> {
  const r = await openDialog(LocationDialog, { location });
  if (!r || r.dir === location.custom) return;
  const apply = (moveExisting: boolean) => rpc('shelf.setLocation', { project, dir: r.dir, moveExisting });
  const title = r.move ? tr('Copying Shelves to the New Directory…', '正在将搁置复制到新目录…') : tr('Change Shelves Location', '更改搁置位置');
  try {
    await runTask(title, () => apply(r.move), { cancellable: false });
  } catch (e) {
    // 目录本身不可用，只切换位置同样会失败。
    if (!r.move || toRpcError(e).code === 'invalidArgs') throw e;
    // 复制失败时原位置未变；仍可只切换位置，把已有搁置留在原处。
    const answer = await confirm({
      type: 'error',
      title: tr('Cannot Move Shelves', '无法移动搁置'),
      message: tr(`Some shelves could not be copied to the new directory:\n${toRpcError(e).message}`, `部分搁置无法复制到新目录：\n${toRpcError(e).message}`),
      okText: tr('Use New', '使用新位置'),
      cancelText: tr('Revert', '还原'),
    });
    if (answer) await apply(false);
  }
}

export function ShelfLocationField() {
  const project = useProject((s) => s.project?.id);
  const [location, setLocation] = useState<Location | null>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let alive = true;
    if (project) rpc('shelf.location', { project }).then((l) => alive && setLocation(l), () => {});
    else setLocation(null);
    return () => {
      alive = false;
    };
  }, [project, version]);
  const run = () =>
    change(project!, location!).then(
      () => setVersion((v) => v + 1),
      (e) => notifyError(tr('Cannot Change Shelves Location', '无法更改搁置位置'), e),
    );
  return (
    <div className="shelf-location-field">
      <Button disabled={!project || !location} onClick={() => void run()}>{tr('Change Shelves Location…', '更改搁置位置…')}</Button>
      <span className="secondary shelf-dir" title={location?.current}>
        {!project ? tr('Open a project to change its shelves location', '打开项目后可更改其搁置位置') : location && tr(`Current location is ${displayPath(location.current)}`, `当前位置为 ${displayPath(location.current)}`)}
      </span>
    </div>
  );
}
