/** 提交消息输入框：右边距线、实时检查与快速修复。历史与模板由外部通过句柄写入。 */
import { history, historyKeymap, isolateHistory, standardKeymap } from '@codemirror/commands';
import { Compartment, EditorSelection, EditorState, type Extension, Prec, type Range, StateEffect, StateField, Transaction } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, drawSelection, highlightSpecialChars, hoverTooltip, keymap, placeholder as cmPlaceholder, showTooltip, tooltips } from '@codemirror/view';
import { type Ref, useImperativeHandle, useLayoutEffect, useMemo, useRef } from 'react';
import { shortcutText } from '@/actions/registry';
import { tr } from '@/i18n';
import { useSettingsStore } from '@/state/settings';
import { useLineHeight } from './CodeEditor';
import { type CommitProblem, type CommitRules, DEFAULT_LIMIT, inspectCommitMessage, reformatCommitMessage, wrapLine } from './commitRules';
import { undoKeymap } from './keymap';
import { h } from './dom';
import { minimalChange } from './edits';
import { geometryEvents } from './events';
import { scrollTrack } from './scrollbar';
import { rightMarginLine } from './visuals';
import './editor.css';
import './commitMessage.css';

export interface CommitMessageHandle {
  readonly view: EditorView;
  getText(): string;
  /** 整体替换（历史、模板、amend）。selectAll 用于历史预览；默认作为单独一步可撤销。 */
  setText(text: string, opts?: { selectAll?: boolean; addToHistory?: boolean }): void;
  focus(): void;
  selectAll(): void;
  /** 重新格式化消息。没有可改的内容时返回 false。 */
  reformat(): boolean;
  problems(): CommitProblem[];
}

export interface CommitMessageEditorProps {
  value: string;
  onChange(text: string): void;
  /** Mod+Enter。 */
  onSubmit?(): void;
  placeholder?: string;
  /** 右边距列，默认 72；同时作为主题与正文的默认上限。 */
  margin?: number;
  /** 是否画右边距线，默认是；检查不受影响。 */
  showMargin?: boolean;
  /** 输入到右边距时自动折行，默认否。 */
  wrapOnTyping?: boolean;
  rules?: CommitRules;
  readOnly?: boolean;
  /** 高度随内容在 min~max 行之间变化；缺省填满容器。 */
  autoGrow?: { minRows: number; maxRows: number };
  onFocusChange?(focused: boolean): void;
  onProblems?(problems: CommitProblem[]): void;
  /** 额外扩展（补全、issue 链接等），请保持引用稳定。 */
  extensions?: Extension;
  ariaLabel?: string;
  className?: string;
  autoFocus?: boolean;
  ref?: Ref<CommitMessageHandle>;
}

export function commitProblemText(p: CommitProblem): string {
  if (p.kind === 'blankLine') return tr('Missing blank line between subject and body', '主题与正文之间缺少空行');
  if (p.kind === 'subjectLimit') return tr(`Subject cannot exceed ${p.limit} characters`, `主题不能超过 ${p.limit} 个字符`);
  return tr(`Body lines cannot exceed ${p.limit} characters`, `正文每行不能超过 ${p.limit} 个字符`);
}

const setRules = StateEffect.define<CommitRules>();
const showFix = StateEffect.define<number | null>();

interface Checked {
  rules: CommitRules;
  problems: CommitProblem[];
  deco: DecorationSet;
}

const underline = { warning: Decoration.mark({ class: 'gcm-problem gcm-problem--warning' }), error: Decoration.mark({ class: 'gcm-problem gcm-problem--error' }) };

function check(doc: string, rules: CommitRules): Checked {
  const problems = inspectCommitMessage(doc, rules);
  const list: Range<Decoration>[] = problems.map((p) => underline[p.kind === 'blankLine' ? 'warning' : 'error'].range(p.from, p.to));
  return { rules, problems, deco: Decoration.set(list, true) };
}

const checks = StateField.define<Checked>({
  create: (s) => check(s.doc.toString(), {}),
  update(v, t) {
    let rules = v.rules;
    for (const e of t.effects) if (e.is(setRules)) rules = e.value;
    return t.docChanged || rules !== v.rules ? check(t.newDoc.toString(), rules) : v;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

function replaceAll(view: EditorView, text: string, userEvent: string): boolean {
  const c = minimalChange(view.state.doc.toString(), text);
  if (!c) return false;
  view.dispatch({ changes: c, userEvent, annotations: isolateHistory.of('full'), scrollIntoView: true });
  return true;
}

const reformatted = (view: EditorView) => reformatCommitMessage(view.state.doc.toString(), view.state.field(checks).rules);
export const canReformat = (view: EditorView) => !view.state.readOnly && reformatted(view) !== view.state.doc.toString();
export const reformat = (view: EditorView): boolean => !view.state.readOnly && replaceAll(view, reformatted(view), 'input.reformat');

function fixesOf(p: CommitProblem): { label: string; run(view: EditorView): void }[] {
  if (p.kind === 'subjectLimit') return [];
  const all = { label: `${tr('Reformat commit message', '重新格式化提交消息')}  ${shortcutText('commitMessage.reformat')}`.trimEnd(), run: (v: EditorView) => void reformat(v) };
  if (p.kind === 'blankLine') return [{ label: tr('Add blank line', '添加空行'), run: (v) => v.dispatch({ changes: { from: p.from, insert: '\n' }, userEvent: 'input.fix' }) }, all];
  const wrap = (v: EditorView) => {
    const l = v.state.doc.line(p.line + 1);
    v.dispatch({ changes: { from: l.from, to: l.to, insert: wrapLine(l.text, p.limit).join('\n') }, userEvent: 'input.fix' });
  };
  return [{ label: tr('Wrap line', '换行'), run: wrap }, all];
}

function problemTooltip(view: EditorView, list: CommitProblem[], onDone: () => void): HTMLElement {
  const dom = h('div', { class: 'gcm-tip', role: 'dialog' });
  for (const p of list) {
    dom.append(h('div', { class: 'gcm-tip-text' }, commitProblemText(p)));
    if (view.state.readOnly) continue;
    const row = h('div', { class: 'gcm-tip-fixes' });
    for (const f of fixesOf(p)) {
      const b = h('button', { type: 'button', class: 'ged-hint-link' }, f.label);
      b.onclick = () => {
        f.run(view);
        onDone();
        view.focus();
      };
      row.append(b);
    }
    if (row.childElementCount) dom.append(row);
  }
  return dom;
}

/** Alt+Enter 打开的修复提示；null 表示未显示。 */
const fixField = StateField.define<number | null>({
  create: () => null,
  update(v, t) {
    for (const e of t.effects) if (e.is(showFix)) return e.value;
    return t.docChanged || t.selection ? null : v;
  },
  provide: (f) =>
    showTooltip.compute([f], (s) => {
      const line = s.field(f);
      if (line === null) return null;
      const list = s.field(checks).problems.filter((p) => p.line === line);
      if (!list.length) return null;
      return {
        pos: s.doc.line(line + 1).from,
        above: false,
        create(view) {
          const dom = problemTooltip(view, list, () => {});
          dom.addEventListener('keydown', (e) => {
            const items = [...dom.querySelectorAll('button')];
            const i = items.indexOf(document.activeElement as HTMLButtonElement);
            if (e.key === 'Escape') {
              view.dispatch({ effects: showFix.of(null) });
              view.focus();
            } else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') items[(i + 1) % items.length]?.focus();
            else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') items[(i - 1 + items.length) % items.length]?.focus();
            else return;
            e.preventDefault();
            e.stopPropagation();
          });
          return { dom, mount: () => dom.querySelector('button')?.focus() };
        },
      };
    }),
});

const hover = hoverTooltip(
  (view, pos) => {
    const list = view.state.field(checks).problems.filter((p) => p.from <= pos && pos <= p.to);
    if (!list.length) return null;
    return { pos: list[0].from, end: list[0].to, above: false, create: () => ({ dom: problemTooltip(view, list, () => {}) }) };
  },
  { hideOnChange: true, hoverTime: 400 },
);

/** 键入使正文行越过右边距时折行；输入法组合期间不处理，避免打断候选。 */
const autoWrap = EditorView.updateListener.of((u) => {
  if (!u.docChanged || u.view.composing || !u.transactions.some((t) => t.isUserEvent('input.type'))) return;
  const { state } = u.view;
  const { head, empty } = state.selection.main;
  const line = state.doc.lineAt(head);
  const { rules } = state.field(checks);
  const limit = rules.bodyLimit ?? DEFAULT_LIMIT;
  if (!empty || line.number === 1 || limit <= 0 || line.length <= limit) return;
  const parts = wrapLine(line.text, limit);
  if (parts.length < 2) return;
  const c = minimalChange(line.text, parts.join('\n'));
  if (!c) return;
  const changes = state.changes({ from: line.from + c.from, to: line.from + c.to, insert: c.insert });
  u.view.dispatch({ changes, selection: EditorSelection.cursor(changes.mapPos(head, 1)), userEvent: 'input.type.wrap' });
});

export function CommitMessageEditor(props: CommitMessageEditorProps) {
  const { value, margin = DEFAULT_LIMIT, showMargin = true, wrapOnTyping = false, readOnly = false, autoGrow, extensions, ariaLabel, className, rules } = props;
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const handleRef = useRef<CommitMessageHandle | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const known = useRef(value);
  const config = useRef<Compartment | null>(null);
  config.current ??= new Compartment();
  const fontSize = useSettingsStore((s) => s.settings?.appearance.editorFontSize ?? 13);
  const fontFamily = useSettingsStore((s) => s.settings?.appearance.editorFont ?? '');
  const lineHeight = useLineHeight(fontSize);
  const text = props.placeholder ?? tr('Commit Message', '提交消息');
  const effective = useMemo<CommitRules>(
    () => ({ blankLine: rules?.blankLine ?? true, subjectLimit: rules?.subjectLimit ?? margin, bodyLimit: rules?.bodyLimit ?? margin }),
    [rules?.blankLine, rules?.subjectLimit, rules?.bodyLimit, margin],
  );

  const configExt = (): Extension => [
    EditorState.readOnly.of(readOnly),
    rightMarginLine(showMargin ? margin : 0),
    cmPlaceholder(text),
    wrapOnTyping ? autoWrap : [],
    EditorView.contentAttributes.of({ 'aria-label': ariaLabel ?? text, 'aria-multiline': 'true', spellcheck: 'false' }),
    EditorView.theme({ '.cm-content': { fontSize: `${fontSize}px`, lineHeight: `${lineHeight}px` } }),
    extensions ?? [],
  ];

  useLayoutEffect(() => {
    const view = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: latest.current.value,
        extensions: [
          EditorState.lineSeparator.of('\n'),
          history(),
          drawSelection(),
          highlightSpecialChars(),
          EditorView.lineWrapping,
          checks,
          fixField,
          hover,
          tooltips({ position: 'fixed' }),
          Prec.high(
            keymap.of([
              {
                key: 'Mod-Enter',
                run: () => {
                  if (!latest.current.onSubmit) return false;
                  latest.current.onSubmit();
                  return true;
                },
              },
              {
                key: 'Alt-Enter',
                run: (v) => {
                  const line = v.state.doc.lineAt(v.state.selection.main.head).number - 1;
                  if (!v.state.field(checks).problems.some((p) => p.line === line)) return false;
                  v.dispatch({ effects: showFix.of(line) });
                  return true;
                },
              },
            ]),
          ),
          keymap.of([...undoKeymap, ...historyKeymap, ...standardKeymap]),
          config.current!.of(configExt()),
          scrollTrack,
          geometryEvents,
          EditorView.updateListener.of((u) => {
            const cur = u.state.field(checks).problems;
            if (cur !== u.startState.field(checks).problems) latest.current.onProblems?.(cur);
            if (u.docChanged) {
              const next = u.state.doc.toString();
              if (next !== known.current) {
                known.current = next;
                latest.current.onChange(next);
              }
            }
            if (u.focusChanged) latest.current.onFocusChange?.(u.view.hasFocus);
          }),
        ],
      }),
    });
    known.current = latest.current.value;
    viewRef.current = view;
    handleRef.current = {
      view,
      getText: () => view.state.doc.toString(),
      setText(t, { selectAll = false, addToHistory = true } = {}) {
        const len = t.length;
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: t },
          selection: selectAll ? { anchor: 0, head: len } : { anchor: len },
          scrollIntoView: true,
          userEvent: 'input.replace',
          annotations: addToHistory ? isolateHistory.of('full') : Transaction.addToHistory.of(false),
        });
      },
      focus: () => view.focus(),
      selectAll: () => view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } }),
      reformat: () => reformat(view),
      problems: () => view.state.field(checks).problems,
    };
    if (latest.current.autoFocus) view.focus();
    return () => {
      handleRef.current = null;
      viewRef.current = null;
      view.destroy();
    };
  }, []);
  useImperativeHandle(props.ref, () => handleRef.current!, []);

  useLayoutEffect(() => {
    if (value === known.current) return;
    known.current = value;
    const view = viewRef.current!;
    const c = minimalChange(view.state.doc.toString(), value);
    if (c) view.dispatch({ changes: c, userEvent: 'external', annotations: isolateHistory.of('full') });
  }, [value]);
  useLayoutEffect(
    () => viewRef.current!.dispatch({ effects: config.current!.reconfigure(configExt()) }),
    [readOnly, showMargin, margin, text, wrapOnTyping, ariaLabel, fontSize, fontFamily, lineHeight, extensions],
  );
  useLayoutEffect(() => viewRef.current!.dispatch({ effects: setRules.of(effective) }), [effective]);

  const style: Record<string, string | number> = { '--ged-lh': `${lineHeight}px` };
  if (autoGrow) {
    style['--gcm-min'] = autoGrow.minRows;
    style['--gcm-max'] = autoGrow.maxRows;
  }
  return <div ref={host} data-context="commitMessage" className={['ged', 'gcm', autoGrow && 'gcm--grow', className].filter(Boolean).join(' ')} style={style} />;
}
