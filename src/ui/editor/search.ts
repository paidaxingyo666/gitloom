/** 查找与替换栏。外观与按键同 IDEA 的编辑器查找栏，匹配逻辑使用 @codemirror/search。 */
import { SearchQuery, closeSearchPanel, findNext, findPrevious, getSearchQuery, openSearchPanel, replaceAll, replaceNext, search, setSearchQuery } from '@codemirror/search';
import { type EditorState, type Extension, StateEffect } from '@codemirror/state';
import { EditorView, type Panel, type ViewUpdate, runScopeHandlers } from '@codemirror/view';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { h, iconButton } from './dom';
import { lineAt } from './lines';
import { setStripes } from './scrollbar';

const LIMIT = 10_000;
const showReplace = StateEffect.define<boolean>();
const history: string[] = [];

function remember(text: string) {
  if (!text) return;
  const i = history.indexOf(text);
  if (i >= 0) history.splice(i, 1);
  history.unshift(text);
  history.length = Math.min(history.length, 30);
}

export interface Matches {
  from: number[];
  to: number[];
  more: boolean;
}

export function collectMatches(state: EditorState, query: SearchQuery, limit = LIMIT): Matches {
  const out: Matches = { from: [], to: [], more: false };
  if (!query.valid) return out;
  const cursor = query.getCursor(state);
  for (let r = cursor.next(); !r.done; r = cursor.next()) {
    if (out.from.length >= limit) {
      out.more = true;
      break;
    }
    // 零宽匹配（如 ^）无法选中，不计入。
    if (r.value.to > r.value.from) {
      out.from.push(r.value.from);
      out.to.push(r.value.to);
    }
  }
  return out;
}

/** 第一个起点 >= pos 的下标。 */
function lowerBound(a: number[], pos: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (a[m] < pos) lo = m + 1;
    else hi = m;
  }
  return lo;
}

const alt = isMac ? '⌥' : 'Alt+';

class FindBar implements Panel {
  top = true;
  dom: HTMLElement;
  private find: HTMLTextAreaElement;
  private replace: HTMLTextAreaElement;
  private count = h('span', { class: 'ged-find-count', role: 'status' });
  private expand: HTMLButtonElement;
  private row2: HTMLElement;
  private opts: Record<'caseSensitive' | 'wholeWord' | 'regexp', HTMLButtonElement>;
  private query: SearchQuery;
  private matches: Matches = { from: [], to: [], more: false };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private popup: HTMLElement | null = null;
  private replacing = false;

  constructor(readonly view: EditorView) {
    this.query = getSearchQuery(view.state);
    const area = (label: string, main: boolean) =>
      h('textarea', { rows: '1', class: 'ged-find-input', 'aria-label': label, placeholder: label, spellcheck: 'false', autocomplete: 'off', 'main-field': main ? 'true' : undefined });
    this.find = area(tr('Search', '查找'), true);
    this.replace = area(tr('Replace', '替换'), false);
    this.find.value = this.query.search;
    this.replace.value = this.query.replace;
    const toggle = (key: keyof FindBar['opts'], icon: string, title: string) => {
      const b = iconButton(icon, title, () => this.flip(key), 'ged-find-opt');
      b.setAttribute('aria-pressed', String(this.query[key]));
      return b;
    };
    this.opts = {
      caseSensitive: toggle('caseSensitive', 'matchCase', tr(`Match Case (${alt}C)`, `区分大小写 (${alt}C)`)),
      wholeWord: toggle('wholeWord', 'words', tr(`Words (${alt}W)`, `全字匹配 (${alt}W)`)),
      regexp: toggle('regexp', 'regex', tr(`Regex (${alt}X)`, `正则表达式 (${alt}X)`)),
    };
    this.expand = iconButton('chevronRight', '', () => this.setReplacing(!this.replacing), 'ged-find-expand');
    const editable = !view.state.readOnly;
    if (!editable) this.expand.style.visibility = 'hidden';
    const btn = (text: string, run: () => void) => {
      const b = h('button', { type: 'button', class: 'ged-btn' }, text);
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', run);
      return b;
    };
    const newLine = (area2: HTMLTextAreaElement) =>
      iconButton('newLine', tr('New Line (Ctrl+Shift+Enter)', '换行 (Ctrl+Shift+Enter)'), () => this.insertNewLine(area2), 'ged-find-opt');
    const row1 = h(
      'div',
      { class: 'ged-find-row' },
      this.expand,
      h(
        'div',
        { class: 'ged-find-field' },
        iconButton('searchHistory', tr(`Search History (${alt}Down)`, `搜索历史 (${alt}↓)`), () => this.toggleHistory(), 'ged-find-opt'),
        this.find,
        newLine(this.find),
        this.opts.caseSensitive,
        this.opts.wholeWord,
        this.opts.regexp,
      ),
      this.count,
      iconButton('up', tr('Previous Occurrence', '上一个匹配项') + (isMac ? ' (⇧⌘G)' : ' (Shift+F3)'), () => this.go(-1)),
      iconButton('down', tr('Next Occurrence', '下一个匹配项') + (isMac ? ' (⌘G)' : ' (F3)'), () => this.go(1)),
      h('span', { class: 'ged-find-gap' }),
      iconButton('close', tr('Close (Esc)', '关闭 (Esc)'), () => closeSearchPanel(this.view)),
    );
    this.row2 = h(
      'div',
      { class: 'ged-find-row', hidden: true },
      h('span', { class: 'ged-find-indent' }),
      h('div', { class: 'ged-find-field' }, this.replace, newLine(this.replace)),
      btn(tr('Replace', '替换'), () => this.doReplace()),
      btn(tr('Replace All', '全部替换'), () => this.doReplaceAll()),
    );
    this.dom = h('div', { class: 'ged-find', role: 'search' }, row1, this.row2);
    this.dom.addEventListener('keydown', this.onKey);
    for (const el of [this.find, this.replace]) el.addEventListener('input', () => this.commit());
    this.setReplacing(false);
    this.resize();
  }

  mount() {
    this.find.focus();
    this.find.select();
    this.refresh();
  }

  setReplacing(on: boolean) {
    this.replacing = on && !this.view.state.readOnly;
    this.row2.hidden = !this.replacing;
    this.expand.classList.toggle('ged-open', this.replacing);
    this.expand.setAttribute('aria-expanded', String(this.replacing));
    this.expand.title = this.replacing ? tr('Switch to Find', '切换到查找') : tr('Switch to Replace', '切换到替换');
    this.expand.setAttribute('aria-label', this.expand.title);
  }

  focusReplace() {
    if (this.find.value) this.replace.focus();
    else this.find.focus();
  }

  private flip(key: keyof FindBar['opts']) {
    this.commit({ [key]: !this.query[key] });
  }

  private commit(change: Partial<{ caseSensitive: boolean; wholeWord: boolean; regexp: boolean }> = {}) {
    const q = new SearchQuery({
      search: this.find.value, replace: this.replace.value, literal: true,
      caseSensitive: this.query.caseSensitive, wholeWord: this.query.wholeWord, regexp: this.query.regexp, ...change,
    });
    this.resize();
    if (q.eq(this.query)) return;
    const moved = q.search !== this.query.search || Object.keys(change).length > 0;
    this.view.dispatch({ effects: setSearchQuery.of(q) });
    if (moved) this.jumpToFirst();
  }

  /** 边输入边跳到光标处或其后的第一个匹配。 */
  private jumpToFirst() {
    const { from } = this.view.state.selection.main;
    const m = this.matches;
    if (!m.from.length) {
      this.view.dispatch({ selection: { anchor: from } });
      return;
    }
    const i = lowerBound(m.from, from) % m.from.length;
    this.view.dispatch({ selection: { anchor: m.from[i], head: m.to[i] }, scrollIntoView: true, userEvent: 'select.search' });
  }

  private go(dir: 1 | -1) {
    remember(this.query.search);
    // findNext 会全选输入框内容，IDEA 中光标保持原位。
    const { selectionStart, selectionEnd } = this.find;
    const focused = document.activeElement === this.find;
    (dir > 0 ? findNext : findPrevious)(this.view);
    if (focused) this.find.setSelectionRange(selectionStart, selectionEnd);
  }

  private doReplace() {
    remember(this.query.search);
    replaceNext(this.view);
  }

  private doReplaceAll() {
    remember(this.query.search);
    replaceAll(this.view);
  }

  private insertNewLine(el: HTMLTextAreaElement) {
    el.focus();
    el.setRangeText('\n', el.selectionStart, el.selectionEnd, 'end');
    this.commit();
  }

  private onKey = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    const stop = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    const inFind = e.target === this.find;
    const inReplace = e.target === this.replace;
    if (e.altKey && !e.ctrlKey && !e.metaKey) {
      const key = ({ KeyC: 'caseSensitive', KeyW: 'wholeWord', KeyX: 'regexp' } as const)[e.code as 'KeyC'];
      if (key) return stop(), this.flip(key);
      if (e.code === 'ArrowDown') return stop(), this.toggleHistory();
    }
    if (e.key === 'Escape' && this.popup) return stop(), this.toggleHistory();
    if (e.key === 'Enter' && (inFind || inReplace)) {
      stop();
      if (e.ctrlKey && e.shiftKey) this.insertNewLine(e.target as HTMLTextAreaElement);
      else if (inFind) this.go(e.shiftKey ? -1 : 1);
      else this.doReplace();
      return;
    }
    if (runScopeHandlers(this.view, e, 'search-panel')) stop();
  };

  private toggleHistory() {
    if (this.popup) {
      this.popup.remove();
      this.popup = null;
      return this.find.focus();
    }
    if (!history.length) return;
    const list = h('div', { class: 'ged-find-history', role: 'listbox', tabindex: '-1', 'aria-label': tr('Search History', '搜索历史') });
    let at = 0;
    const paint = () =>
      [...list.children].forEach((c, i) => {
        c.setAttribute('aria-selected', String(i === at));
        if (i === at) c.scrollIntoView({ block: 'nearest' });
      });
    const pick = (i: number) => {
      this.find.value = history[i];
      this.toggleHistory();
      this.commit();
    };
    history.forEach((t, i) => {
      const o = h('div', { role: 'option' }, t.replace(/\n/g, '⏎'));
      o.addEventListener('mousedown', (e) => {
        e.preventDefault();
        pick(i);
      });
      list.append(o);
    });
    list.addEventListener('keydown', (e) => {
      const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      if (step) at = (at + step + history.length) % history.length;
      else if (e.key === 'Home') at = 0;
      else if (e.key === 'End') at = history.length - 1;
      else if (e.key === 'Enter') pick(at);
      else return;
      e.preventDefault();
      e.stopPropagation();
      paint();
    });
    list.addEventListener('blur', () => {
      list.remove();
      if (this.popup === list) this.popup = null;
    });
    this.popup = list;
    this.dom.append(list);
    list.focus();
    paint();
  }

  private resize() {
    for (const el of [this.find, this.replace]) el.rows = Math.min(6, el.value.split('\n').length);
  }

  private refresh() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const { state } = this.view;
    this.matches = collectMatches(state, this.query);
    const lines = new Set(this.matches.from.map((p) => lineAt(state.doc, p)));
    this.paintCount();
    const marks = [...lines].map((l) => ({ range: [l, l + 1] as [number, number], type: 'search' as const }));
    // 可能处在更新过程中，不能同步派发。
    queueMicrotask(() => this.dom.isConnected && this.view.dispatch({ effects: setStripes.of({ source: 'search', marks }) }));
  }

  private paintCount() {
    const { from, to, more } = this.matches;
    const n = from.length;
    const { main } = this.view.state.selection;
    const i = lowerBound(from, main.from);
    let text = '';
    if (this.query.search) {
      if (!this.query.valid) text = tr('Bad pattern', '表达式无效');
      else if (!n) text = tr('0 results', '0 个结果');
      else if (more) text = tr(`More than ${LIMIT} matches`, `超过 ${LIMIT} 个匹配项`);
      else if (from[i] === main.from && to[i] === main.to) text = `${i + 1}/${n}`;
      else text = tr(n === 1 ? '1 result' : `${n} results`, `${n} 个结果`);
    }
    if (this.count.textContent !== text) this.count.textContent = text;
    this.count.classList.toggle('ged-find-none', !!this.query.search && !n);
  }

  update(u: ViewUpdate) {
    let changed = u.docChanged;
    for (const t of u.transactions)
      for (const e of t.effects) {
        if (e.is(setSearchQuery)) {
          const q = e.value;
          if (q.search !== this.find.value) this.find.value = q.search;
          if (q.replace !== this.replace.value) this.replace.value = q.replace;
          this.query = q;
          for (const k of Object.keys(this.opts) as (keyof FindBar['opts'])[]) this.opts[k].setAttribute('aria-pressed', String(q[k]));
          this.resize();
          changed = true;
          clearTimeout(this.timer);
          this.timer = undefined;
          this.refresh();
        } else if (e.is(showReplace)) {
          this.setReplacing(e.value);
          if (e.value) queueMicrotask(() => this.focusReplace());
        }
      }
    if (u.docChanged && changed && this.timer === undefined) {
      // 大文档中每次击键都全文扫描代价过高，合并到停顿后。
      this.timer = setTimeout(() => this.refresh(), u.state.doc.length > 200_000 ? 200 : 30);
    }
    if (u.selectionSet) this.paintCount();
  }

  destroy() {
    clearTimeout(this.timer);
    remember(this.query.search);
    const { view } = this;
    queueMicrotask(() => view.dom.isConnected && view.dispatch({ effects: setStripes.of({ source: 'search', marks: [] }) }));
  }
}

export const searchExtension: Extension = search({
  top: true,
  literal: true,
  createPanel: (view) => new FindBar(view),
  scrollToMatch: (r, view) => {
    const b = view.lineBlockAt(r.from);
    const s = view.scrollDOM;
    const visible = b.top >= s.scrollTop && b.bottom <= s.scrollTop + s.clientHeight;
    return EditorView.scrollIntoView(r, { y: visible ? 'nearest' : 'center' });
  },
});

export function openFind(view: EditorView): boolean {
  openSearchPanel(view);
  view.dispatch({ effects: showReplace.of(false) });
  return true;
}

export function openReplace(view: EditorView): boolean {
  if (view.state.readOnly) return openFind(view);
  openSearchPanel(view);
  view.dispatch({ effects: showReplace.of(true) });
  return true;
}
