/** 常用消息框：confirm / prompt / messageBox。 */
import { useState } from 'react';
import type { ReactNode } from 'react';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { openDialog } from '@/state/dialogs';
import type { DialogProps } from '@/state/dialogs';
import { setUiState, useSettingsStore } from '@/state/settings';
import { Button } from './Button';
import { Checkbox } from './Checkbox';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import { TextArea, TextField } from './TextField';

export type MessageType = 'info' | 'question' | 'warning' | 'error' | 'success';
const ICON: Record<MessageType, string> = { info: 'dialogInfo', question: 'dialogQuestion', warning: 'dialogWarning', error: 'dialogError', success: 'dialogSuccess' };

export interface DoNotAsk {
  /** 记入 settings.ui 的键；记住后以后直接返回当时的选择。 */
  key?: string;
  /** 复选框文字，默认 “Don't ask again”。 */
  text?: string;
  /** 自行持久化（例如写入正式设置项）；仅在勾选且未取消时调用。 */
  onRemember?: (choice: string) => void;
  /** 选择“否”类按钮时不允许记住，默认 true 表示任意非取消选择都记住。 */
  onlyOk?: boolean;
}

interface MessageButton {
  id: string;
  text: string;
  danger?: boolean;
}

interface MessageProps extends DialogProps<string> {
  title: string;
  message: ReactNode;
  type: MessageType;
  /** 依次为主按钮、其他按钮；取消单列。 */
  buttons: MessageButton[];
  cancelText: string | null;
  doNotAsk?: DoNotAsk;
}

function MessageDialog({ title, message, type, buttons, cancelText, doNotAsk, close }: MessageProps) {
  const [remember, setRemember] = useState(false);
  const pick = (id: string) => {
    if (remember && doNotAsk && !(doNotAsk.onlyOk && id !== buttons[0].id)) {
      if (doNotAsk.key) setUiState(`doNotAsk.${doNotAsk.key}`, id);
      doNotAsk.onRemember?.(id);
    }
    close(id);
  };
  const [main, ...others] = buttons;
  const nodes = [
    <Button key={main.id} data-default variant={main.danger ? 'danger' : 'primary'} autoFocus onClick={() => pick(main.id)}>
      {main.text}
    </Button>,
    ...others.map((b) => (
      <Button key={b.id} variant={b.danger ? 'danger' : 'default'} onClick={() => pick(b.id)}>
        {b.text}
      </Button>
    )),
    cancelText !== null && (
      <Button key="\0cancel" onClick={() => close()}>
        {cancelText}
      </Button>
    ),
  ];
  return (
    <Dialog
      title={title}
      noTitleBar
      className="msg"
      role="alertdialog"
      // 没有取消按钮的单按钮消息框，Esc 等同确认。
      onCancel={() => (cancelText === null && buttons.length === 1 ? pick(main.id) : close())}
      onOk={() => pick(main.id)}
      footer={
        <div className="dlg-footer">
          <span className="dlg-footer-gap" />
          {isMac ? nodes.reverse() : nodes}
        </div>
      }
    >
      <div className="msg-body">
        <Icon name={ICON[type]} size={32} />
        <div className="msg-main">
          <div className="msg-title">{title}</div>
          <div className="msg-text selectable">{message}</div>
          {doNotAsk && (
            <Checkbox className="msg-dna" checked={remember} onChange={setRemember}>
              {doNotAsk.text ?? tr("Don't ask again", '不再询问')}
            </Checkbox>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function remembered(d?: DoNotAsk): string | undefined {
  return d?.key ? (useSettingsStore.getState().settings?.ui[`doNotAsk.${d.key}`] as string | undefined) : undefined;
}

export interface ConfirmOptions {
  title: string;
  message: ReactNode;
  okText?: string;
  cancelText?: string;
  /** 第三个（及更多）按钮；字符串等同 `{ id: 'extra', text }`。 */
  extra?: string | MessageButton | MessageButton[];
  type?: MessageType;
  /** 主按钮用红色。 */
  danger?: boolean;
  doNotAsk?: DoNotAsk;
}

/**
 * 确认框。取消返回 false（可直接用于 if），主按钮返回 'ok'，其他按钮返回其 id（字符串形式的 extra 为 'extra'）。
 */
export async function confirm(o: ConfirmOptions): Promise<false | 'ok' | (string & {})> {
  const saved = remembered(o.doNotAsk);
  if (saved) return saved;
  const extra = !o.extra ? [] : typeof o.extra === 'string' ? [{ id: 'extra', text: o.extra }] : Array.isArray(o.extra) ? o.extra : [o.extra];
  const r = await openDialog(MessageDialog, {
    title: o.title,
    message: o.message,
    type: o.type ?? 'question',
    buttons: [{ id: 'ok', text: o.okText ?? tr('OK', '确定'), danger: o.danger }, ...extra],
    cancelText: o.cancelText ?? tr('Cancel', '取消'),
    doNotAsk: o.doNotAsk,
  });
  return r ?? false;
}

/** 只需告知的消息框，或给出多个按钮；返回按钮下标，关闭返回 -1。 */
export async function messageBox(o: { title: string; message: ReactNode; type?: MessageType; buttons?: string[]; doNotAsk?: DoNotAsk }): Promise<number> {
  const texts = o.buttons ?? [tr('OK', '确定')];
  const saved = remembered(o.doNotAsk);
  const r =
    saved ??
    (await openDialog(MessageDialog, { title: o.title, message: o.message, type: o.type ?? 'info', buttons: texts.map((text, i) => ({ id: String(i), text })), cancelText: null, doNotAsk: o.doNotAsk }));
  return r === undefined ? -1 : Number(r);
}

export type PromptValidation = string | { warning: string } | null | undefined | false;

export interface PromptOptions {
  title: string;
  /** 输入框上方的说明。 */
  message?: ReactNode;
  value?: string;
  placeholder?: string;
  okText?: string;
  multiline?: boolean;
  mono?: boolean;
  password?: boolean;
  /** 初始选区，默认全选。 */
  selection?: [number, number];
  /** 返回错误文字则禁用确定；`{ warning }` 只提示。 */
  validate?: (value: string) => PromptValidation;
  /** 允许空值，默认不允许。 */
  allowEmpty?: boolean;
  width?: number;
}

function PromptDialog({ close, ...o }: PromptOptions & DialogProps<string>) {
  const [value, setValue] = useState(o.value ?? '');
  const [touched, setTouched] = useState(false);
  const v = o.validate?.(value);
  const error = typeof v === 'string' ? v : undefined;
  const warning = v && typeof v === 'object' ? v.warning : undefined;
  const common = {
    value,
    placeholder: o.placeholder,
    mono: o.mono,
    autoFocus: true,
    // 刚打开就标红会干扰用户，改动后再显示错误。
    error: touched ? error : undefined,
    warning,
    'aria-label': typeof o.message === 'string' ? o.message : o.title,
    onChange: (s: string) => {
      setTouched(true);
      setValue(s);
    },
  };
  const select = (el: HTMLInputElement | HTMLTextAreaElement | null) => {
    if (!el || el.dataset.selected) return;
    el.dataset.selected = '1';
    el.setSelectionRange(...(o.selection ?? [0, el.value.length]));
  };
  return (
    <Dialog title={o.title} width={o.width ?? 400} okText={o.okText} okDisabled={!!error || (!o.allowEmpty && !value.trim())} onOk={() => close(value)}>
      <div className="prompt-form">
        {o.message && <div>{o.message}</div>}
        {o.multiline ? <TextArea {...common} rows={6} ref={select} /> : <TextField {...common} type={o.password ? 'password' : 'text'} ref={select} />}
      </div>
    </Dialog>
  );
}

/** 单个输入框的对话框；取消返回 undefined。 */
export function prompt(o: PromptOptions): Promise<string | undefined> {
  return openDialog(PromptDialog, o);
}
