/** 合并多个提交消息，规则同 IDEA 的 GitSquashedCommitsMessage.prettySquash。 */
const SEPARATOR = '\n\n\n';
const AUTOSQUASH = /^(?:fixup|squash|amend)! (.+)/;

export const subjectOf = (message: string) => message.split(/\r?\n/, 1)[0].trim();

const target = (message: string) => AUTOSQUASH.exec(subjectOf(message))?.[1];

/** 去掉 fixup!/squash!/amend! 主题行，只留正文。 */
export function trimAutosquash(message: string): string {
  return target(message) === undefined ? message : message.replace(/^[^\n]*(\r?\n)*/, '');
}

export const joinMessages = (a: string, b: string) => a + SEPARATOR + b;

export function prettySquash(messages: readonly string[]): string {
  const subjects = new Set(messages.filter((m) => target(m) === undefined).map(subjectOf));
  const out = new Set<string>();
  for (const m of messages) {
    const t = target(m);
    if (t === undefined || !subjects.has(t)) out.add(m);
    else if (trimAutosquash(m).trim()) out.add(trimAutosquash(m));
  }
  return [...out].join(SEPARATOR);
}
