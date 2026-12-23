import { isTauri, on, rpc } from '@/api/client';
import type { Interaction } from '@/api/contract';
import { tr } from '@/i18n';
import { openDialog, useDialogs } from '@/state/dialogs';
import { displayPath } from '@/app/paths';
import { HostKeyDialog, InputDialog, LoginDialog, MessageDialog, SecretDialog } from './dialogs';
import { InteractionQueue } from './queue';

const DONE = 'interaction-done';

function open(i: Interaction): Promise<unknown> {
  switch (i.kind) {
    case 'credentials': return openDialog(LoginDialog, i.payload);
    case 'passphrase':
      return openDialog(SecretDialog, {
        title: i.payload.gpg ? tr('GPG Key Passphrase', 'GPG 密钥口令') : tr('SSH Key Passphrase', 'SSH 密钥口令'),
        message: i.payload.gpg ? tr(`Enter passphrase for GPG key ${i.payload.key}`, `输入 GPG 密钥 ${i.payload.key} 的口令`) : tr(`Enter passphrase for private key ${displayPath(i.payload.key)}`, `输入私钥 ${displayPath(i.payload.key)} 的口令`),
        label: tr('Passphrase:', '口令：'),
        failed: i.payload.failed,
      });
    case 'sshPassword':
      return openDialog(SecretDialog, {
        title: tr('SSH Password Login', 'SSH 密码登录'),
        message: tr(`Password for ${i.payload.target}`, `${i.payload.target} 的密码`),
        label: tr('Password:', '密码：'),
        failed: i.payload.failed,
      });
    case 'hostKey': return openDialog(HostKeyDialog, i.payload);
    case 'secret': return openDialog(InputDialog, i.payload);
    case 'commitMessage': return openDialog(MessageDialog, i.payload);
  }
}

const queue = new InteractionQueue({
  show(i) {
    const result = open(i);
    const { stack } = useDialogs.getState();
    const entry = stack[stack.length - 1];
    return { result, close: () => entry.close() };
  },
  respond(id, value) {
    // 其他窗口也收到了同一请求；先通知它们撤下，再应答。
    if (isTauri) void import('@tauri-apps/api/event').then(({ emit }) => emit(DONE, { id }));
    void rpc('app.respond', { id, value }).catch(() => {});
  },
});

export function initInteractions() {
  on('interaction', (i) => queue.push(i));
  on('interaction.closed', ({ id }) => queue.closed(id));
  if (isTauri) void import('@tauri-apps/api/event').then(({ listen }) => listen<{ id: string }>(DONE, (e) => queue.closed(e.payload.id)));
  // 没有窗口期间发起的提问没人收到，不补上的话任务会一直等下去。
  void rpc('app.interactions', {}).then((list) => list.forEach((i) => queue.push(i))).catch(() => {});
}

/** 最后一个窗口关闭前调用：取消未应答的提问，让 git 进程得以结束。 */
export function cancelInteractions() {
  for (const id of queue.pending()) void rpc('app.respond', { id, value: null }).catch(() => {});
}
