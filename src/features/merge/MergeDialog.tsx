/** 合并窗口：外框、底部按钮与各项确认。内容可为文本三方合并，或只能整体取舍的二进制文件。 */
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { toRpcError } from '@/api/client';
import type { ContentPayload } from '@/api/contract';
import { tr } from '@/i18n';
import type { DialogProps } from '@/state/dialogs';
import { beforeLeave } from '@/state/leave';
import { Banner, Dialog, confirm } from '@/ui';
import { type MergeStatus, MergeViewer, type MergeViewerHandle } from './MergeViewer';
import type { Side } from './model';
import { type Discard, discardText, unprocessedText } from './text';

export type MergeContent = { kind: 'text'; left: string; base: string; right: string } | { kind: 'binary'; left: ContentPayload; right: ContentPayload };

export interface MergeDialogProps extends DialogProps<'applied' | 'aborted'> {
  title: string;
  fileName: string;
  titles: { left: ReactNode; center: ReactNode; right: ReactNode };
  content: MergeContent;
  /** 失败时抛出，窗口保持打开并显示原因；返回 false 表示用户取消。 */
  onApply(text: string): Promise<void | boolean>;
  onAccept(side: Side): Promise<void | boolean>;
  abortText?: string;
  /** 关闭前询问（补丁合并的“中止/跳过”）；返回 false 继续编辑。 */
  onAbort?(): Promise<boolean>;
  /** 冲突已在别处解决时回调 true。 */
  watchOutdated?(cb: (outdated: boolean) => void): () => void;
  /** 冲突失效后取消时，把文件恢复成打开窗口之前的样子。 */
  onRestore?(): Promise<void>;
}

const IDLE: MergeStatus = { ready: false, modified: false, changes: 0, conflicts: 0 };

export function MergeDialog(p: MergeDialogProps) {
  const viewer = useRef<MergeViewerHandle>(null);
  const [status, setStatus] = useState(IDLE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outdated, setOutdated] = useState(false);
  const working = useRef(false);
  const { watchOutdated } = p;
  useEffect(() => watchOutdated?.((v) => !working.current && setOutdated(v)), [watchOutdated]);

  const finish = async (f: () => Promise<void | boolean>) => {
    working.current = true;
    setBusy(true);
    setError(null);
    try {
      if ((await f()) !== false) return p.close('applied');
    } catch (e) {
      const err = toRpcError(e);
      if (!err.canceled) setError(err.code === 'notConflicted' ? outdatedText() : err.message);
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  /** 确认框打开期间再次触发（例如连按 Esc）不应叠加。 */
  const asking = useRef(false);
  const once = async (f: () => Promise<unknown>) => {
    if (asking.current || working.current) return;
    asking.current = true;
    try {
      await f();
    } finally {
      asking.current = false;
    }
  };

  /** 紧跟在编辑之后按下快捷键时，渲染用的 status 可能还是旧值。 */
  const now = () => viewer.current?.getStatus() ?? status;

  const discard = async (kind: Discard) => {
    if (!now().modified) return true;
    const t = discardText(kind);
    return !!(await confirm({ title: t.title, message: t.message, okText: t.ok, cancelText: tr('Continue Merge', '继续合并'), type: 'question' }));
  };

  const apply = () =>
    once(async () => {
      const { ready, changes, conflicts } = now();
      if (!ready) return;
      if (changes + conflicts > 0) {
        const ok = await confirm({
          title: tr('Apply Changes', '应用更改'),
          message: unprocessedText(changes, conflicts),
          okText: tr('Apply Changes and Mark Resolved', '应用更改并标记为已解决'),
          cancelText: tr('Continue Merge', '继续合并'),
          type: 'question',
        });
        if (!ok) return;
      }
      await finish(() => p.onApply(viewer.current!.getText()));
    });
  const accept = (side: Side) =>
    once(async () => {
      if (await discard(side)) await finish(() => p.onAccept(side));
    });
  const cancel = () =>
    once(async () => {
      if (outdated && p.onRestore) {
        const r = await confirm({
          title: tr('Cancel File Merge', '取消文件合并'),
          message: tr('Merge conflict is outdated. Restore file content prior to conflict resolve start?', '合并冲突已过期。要将文件恢复到开始解决冲突之前的内容吗？'),
          okText: tr('Restore', '恢复'),
          cancelText: tr('Do Nothing', '不执行任何操作'),
          type: 'question',
        });
        if (!r) return p.close('aborted');
        setBusy(true);
        try {
          await p.onRestore();
          p.close('aborted');
        } catch (e) {
          setError(toRpcError(e).message);
          setBusy(false);
        }
        return;
      }
      if (p.onAbort ? await p.onAbort() : await discard('cancel')) p.close('aborted');
    });

  // 关闭窗口不经过“取消”，在这里同样询问。正在写入时先不关。
  const leave = async () => {
    let ok = false;
    await once(async () => void (ok = await discard('cancel')));
    return ok;
  };
  const latestLeave = useRef(leave);
  latestLeave.current = leave;
  useEffect(() => beforeLeave(() => latestLeave.current()), []);

  const text = p.content.kind === 'text' ? p.content : null;
  const binary = p.content.kind === 'binary' ? p.content : null;
  return (
    <Dialog
      title={p.title}
      className="mrg-dialog"
      sizeKey={binary ? 'merge.binary' : 'merge.window'}
      width={binary ? 560 : '92vw'}
      height={binary ? undefined : '90vh'}
      minWidth={binary ? 420 : 760}
      minHeight={binary ? 200 : 360}
      noPadding
      context="merge"
      busy={busy}
      onCancel={() => void cancel()}
      cancelText={p.abortText ?? tr('Cancel', '取消')}
      onOk={text ? () => void apply() : undefined}
      okText={tr('Apply', '应用')}
      okDisabled={!status.ready || outdated}
      leftButtons={[
        { text: tr('Accept Left', '接受左侧'), run: () => void accept('left'), disabled: outdated },
        { text: tr('Accept Right', '接受右侧'), run: () => void accept('right'), disabled: outdated },
      ]}
    >
      {outdated && (
        <Banner type="error" actions={[{ text: tr('Abort Resolve', '中止解决'), run: () => void cancel() }]}>
          {outdatedText()}
        </Banner>
      )}
      {error && (
        <Banner type="error" onClose={() => setError(null)}>
          {error}
        </Banner>
      )}
      {text && <MergeViewer ref={viewer} left={text.left} base={text.base} right={text.right} fileName={p.fileName} titles={p.titles} onStatus={setStatus} onFinish={() => void apply()} />}
      {binary && (
        <div className="mrg-binary">
          <div className="mrg-binary-note">{tr('Binary files cannot be merged. Accept one of the versions.', '二进制文件无法合并，请接受其中一个版本。')}</div>
          <div className="mrg-binary-sides">
            <BinarySide title={p.titles.left} c={binary.left} />
            <BinarySide title={p.titles.right} c={binary.right} />
          </div>
        </div>
      )}
    </Dialog>
  );
}

const outdatedText = () => tr('Conflict is not valid and no longer can be resolved.', '冲突已失效，无法再解决。');

function BinarySide({ title, c }: { title: ReactNode; c: ContentPayload }) {
  return (
    <div className="mrg-binary-side">
      <div className="mrg-binary-title">{title}</div>
      <div className="mrg-binary-body">{c.imageDataUrl ? <img src={c.imageDataUrl} alt="" draggable={false} /> : <span>{c.exists ? tr(`Binary file, ${c.size} bytes`, `二进制文件，${c.size} 字节`) : tr('File does not exist', '文件不存在')}</span>}</div>
    </div>
  );
}
