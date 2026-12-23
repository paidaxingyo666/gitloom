/**
 * git / ssh 提问的对话框。密码只存在于组件状态与应答参数中，
 * 不写日志、不持久化，关闭即丢弃。
 */
import { useState } from 'react';
import type { ReactNode } from 'react';
import type { Interaction } from '@/api/contract';
import { displayPath } from '@/app/paths';
import { tr } from '@/i18n';
import type { DialogProps } from '@/state/dialogs';
import { getSettings, setUiState } from '@/state/settings';
import { Checkbox, Dialog, Radio, TextField } from '@/ui';
import { CommitMessageEditor } from '@/ui/editor';
import './credentials.css';

type Of<K extends Interaction['kind']> = Extract<Interaction, { kind: K }>['payload'];

const Row = ({ label, children }: { label: string; children: ReactNode }) => (
  <>
    <span className="cred-label">{label}</span>
    {children}
  </>
);

/** 去掉协议与用户信息后的显示地址，与 IDEA 相同。 */
export const displayUrl = (url: string): string => url.replace(/^[a-z][a-z\d+.-]*:\/\//i, '').replace(/^[^/@]*@/, '');

const LOGINS = 'credentials.logins';
const savedLogins = (): Record<string, string> => getSettings().ui[LOGINS] ?? {};

const Failed = ({ children }: { children: ReactNode }) => <div className="cred-failed">{children}</div>;

export type LoginAnswer = { username: string; password: string; remember: boolean } | { useHelper: true };

export function LoginDialog({ url, username, lastUsername, failed, helper, close }: Of<'credentials'> & DialogProps<LoginAnswer>) {
  const known = username ?? (lastUsername || savedLogins()[url] || '');
  const [user, setUser] = useState(known);
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(true);
  const [useHelper, setUseHelper] = useState(helper === 'available');
  const [tried, setTried] = useState(false);
  const ok = () => {
    if (useHelper) return close({ useHelper: true });
    setTried(true);
    const name = user.trim();
    if (!name || !password) return;
    // 只记用户名，下次预先填好；密码从不写入设置。
    if (!username && remember) setUiState(LOGINS, { ...savedLogins(), [url]: name });
    close({ username: name, password, remember });
  };
  const form = (
    <div className={`cred-form${helper === 'available' ? ' cred-indent' : ''}`}>
      <Row label={tr('Username:', '用户名：')}>
        <TextField value={user} onChange={setUser} disabled={useHelper || !!username} autoFocus={!known && !useHelper} autoComplete="off" aria-label={tr('Username:', '用户名：')} error={tried && !user.trim() ? tr('Username cannot be empty', '用户名不能为空') : undefined} />
      </Row>
      <Row label={tr('Password:', '密码：')}>
        <TextField type="password" value={password} onChange={setPassword} disabled={useHelper} autoFocus={!!known && !useHelper} autoComplete="off" aria-label={tr('Password:', '密码：')} error={tried && !password ? tr('Password cannot be empty', '密码不能为空') : undefined} />
      </Row>
      <span />
      {helper === 'active' ? (
        <span className="secondary cred-hint">{tr('The credentials will be saved by the Git credential helper.', '凭据将由 Git 凭据助手保存。')}</span>
      ) : (
        <Checkbox checked={remember} disabled={useHelper} onChange={setRemember} tooltip={rememberTip()}>{rememberText()}</Checkbox>
      )}
    </div>
  );
  return (
    <Dialog title={tr(`Log In to ${displayUrl(url)}`, `登录 ${displayUrl(url)}`)} width={460} onOk={ok} okText={tr('Log In', '登录')}>
      {failed && <Failed>{tr('Authentication failed. Check the username and password.', '身份验证失败，请检查用户名和密码。')}</Failed>}
      {helper === 'available' ? (
        <>
          <Radio checked={!useHelper} onSelect={() => setUseHelper(false)} name="cred-way">{tr('Enter credentials', '输入凭据')}</Radio>
          {form}
          <Radio autoFocus checked={useHelper} onSelect={() => setUseHelper(true)} name="cred-way">{tr('Use credentials helper', '使用凭据助手')}</Radio>
        </>
      ) : (
        <>
          <div className="cred-message">{tr('Enter credentials:', '输入凭据：')}</div>
          {form}
        </>
      )}
      <div className="secondary cred-hint">{tr('Many hosting services require a personal access token instead of the account password.', '许多托管服务要求使用个人访问令牌而不是账号密码。')}</div>
    </Dialog>
  );
}

const rememberText = () => tr('Remember until exit', '退出前记住');
const rememberTip = () => tr('Kept in memory only, until the application is closed', '仅保存在内存中，退出应用后清除');

interface SecretProps extends DialogProps<{ value: string; remember: boolean }> {
  title: string;
  message: string;
  label: string;
  /** 上次输入的内容不正确。 */
  failed: boolean;
}

export function SecretDialog({ title, message, label, failed, close }: SecretProps) {
  const [value, setValue] = useState('');
  const [remember, setRemember] = useState(true);
  return (
    <Dialog
      title={title}
      width={460}
      onOk={() => close({ value, remember })}
      okDisabled={!value}
      footerLeft={<Checkbox checked={remember} onChange={setRemember} tooltip={rememberTip()}>{rememberText()}</Checkbox>}
    >
      {failed && <Failed>{tr(`Incorrect ${label.replace(/:$/, '').toLowerCase()}. Try again.`, `${label.replace(/：$/, '')}不正确，请重试。`)}</Failed>}
      <div className="cred-message">{message}</div>
      <div className="cred-form">
        <Row label={label}><TextField type="password" value={value} onChange={setValue} autoFocus autoComplete="off" aria-label={label} /></Row>
      </div>
    </Dialog>
  );
}

/** 键盘交互式认证等通用提问；看上去在问密码时遮住输入。 */
export function InputDialog({ text, pin, close }: Of<'secret'> & DialogProps<{ value: string }>) {
  const [value, setValue] = useState('');
  const visible = /user\s*name|yes\/no/i.test(text) && !/pass/i.test(text);
  return (
    <Dialog title={pin ? tr('SSH Pin Passphrase', 'SSH PIN') : tr('SSH Keyboard Interactive', 'SSH 键盘交互')} width={460} onOk={() => close({ value })}>
      <div className="cred-message selectable">{pin ? tr(`PIN for "${pin}":`, `“${pin}”的 PIN：`) : text}</div>
      <TextField type={visible ? 'text' : 'password'} value={value} onChange={setValue} autoFocus autoComplete="off" aria-label={text} style={{ width: '100%' }} />
    </Dialog>
  );
}

export function HostKeyDialog({ text, close }: Of<'hostKey'> & DialogProps<{ accept: boolean }>) {
  // 密钥已改变可能意味着中间人攻击；OpenSSH 会直接拒绝，这里只需如实显示原文。
  return (
    <Dialog title={tr('SSH Confirmation', 'SSH 确认')} width={560} onOk={() => close({ accept: true })} okText={tr('Yes', '是')} cancelText={tr('No', '否')} onCancel={() => close({ accept: false })}>
      <div className="cred-host selectable">{text.replace(/\s*(Are you sure you want to continue connecting)?\s*\(yes\/no.*?\)\??\s*$/i, '').trim()}</div>
      <div className="cred-message">{tr('Are you sure you want to continue connecting?', '确定要继续连接吗？')}</div>
    </Dialog>
  );
}

export function MessageDialog({ root, message, purpose, close }: Of<'commitMessage'> & DialogProps<{ message: string }>) {
  const [text, setText] = useState(message);
  return (
    <Dialog
      title={tr('Git Commit Message', 'Git 提交消息')}
      width={640}
      height={400}
      sizeKey="git.commitMessage"
      onOk={() => close({ message: text })}
      okDisabled={!text.trim()}
      okText={purpose === 'other' ? undefined : tr('Continue Rebasing', '继续变基')}
    >
      <div className="cred-editor">
        <div className="secondary ellipsis" title={root}>{tr(`Git Root: ${displayPath(root)}`, `Git 根：${displayPath(root)}`)}</div>
        <div className="cred-editor-body"><CommitMessageEditor value={text} onChange={setText} autoFocus /></div>
      </div>
    </Dialog>
  );
}
