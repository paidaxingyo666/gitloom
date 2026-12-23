/** 语法高亮：按文件名异步加载语言包，颜色全部映射到 --syn-* 变量。 */
import { HighlightStyle, LanguageDescription, type LanguageSupport, syntaxHighlighting } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import type { Extension } from '@codemirror/state';
import { type Tag, tags as t } from '@lezer/highlight';

const v = (name: string, fallback?: string) => (fallback ? `var(--syn-${name}, var(--syn-${fallback}))` : `var(--syn-${name})`);
const rule = (tag: Tag | readonly Tag[], color: string, extra: Record<string, string> = {}) => ({ tag, color, ...extra });

const style = HighlightStyle.define([
  rule([t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword, t.definitionKeyword, t.moduleKeyword, t.self, t.bool, t.null, t.atom], v('keyword')),
  rule([t.string, t.character, t.regexp, t.special(t.string)], v('string')),
  rule(t.escape, v('escape', 'keyword')),
  rule([t.number, t.integer, t.float, t.unit, t.color], v('number')),
  rule([t.lineComment, t.blockComment, t.comment], v('comment')),
  rule(t.docComment, v('doc', 'comment'), { fontStyle: 'italic' }),
  rule([t.function(t.definition(t.variableName)), t.function(t.definition(t.propertyName)), t.definition(t.function(t.variableName))], v('function')),
  rule([t.propertyName, t.definition(t.propertyName)], v('property')),
  rule([t.constant(t.variableName), t.constant(t.propertyName), t.constant(t.name)], v('property'), { fontStyle: 'italic' }),
  rule([t.typeName, t.className, t.namespace, t.definition(t.typeName)], v('type')),
  rule([t.meta, t.annotation, t.processingInstruction, t.documentMeta], v('meta')),
  rule(t.tagName, v('tag')),
  rule(t.attributeName, v('attribute')),
  rule(t.attributeValue, v('string')),
  rule(t.heading, v('keyword'), { fontWeight: '600' }),
  rule([t.link, t.url], 'var(--fg-link)', { textDecoration: 'underline' }),
  rule(t.strong, 'inherit', { fontWeight: '600' }),
  rule(t.emphasis, 'inherit', { fontStyle: 'italic' }),
  rule(t.strikethrough, 'inherit', { textDecoration: 'line-through' }),
  rule(t.inserted, 'var(--vcs-added)'),
  rule(t.deleted, 'var(--vcs-deleted)'),
  rule(t.invalid, 'var(--fg-error)'),
]);

export const syntaxColors: Extension = syntaxHighlighting(style);

const MAX_HIGHLIGHT_CHARS = 2 * 1024 * 1024;
const MAX_LINE = 20_000;

/** 超大文件或存在超长行（压缩后的脚本等）时关闭高亮，避免阻塞界面。 */
export function isTooBigToHighlight(text: string): boolean {
  if (text.length > MAX_HIGHLIGHT_CHARS) return true;
  for (let i = 0; ; ) {
    const nl = text.indexOf('\n', i);
    if ((nl < 0 ? text.length : nl) - i > MAX_LINE) return true;
    if (nl < 0) return false;
    i = nl + 1;
  }
}

/** language-data 未覆盖、但在仓库里常见的文件名。 */
const ALIASES: [RegExp, string][] = [
  [/^(tsconfig|jsconfig).*\.json$|\.(jsonc|json5|webmanifest)$|^\.(prettierrc|eslintrc|babelrc)$/i, 'JSON'],
  [/\.(mts|cts)$/i, 'TypeScript'],
  [/\.(iml|xsd|xsl|xslt|svg|plist|csproj|vcxproj|props|targets|fxml|pom)$/i, 'XML'],
  [/\.(gradle)$|^Jenkinsfile$/i, 'Groovy'],
  [/\.(kts)$/i, 'Kotlin'],
  [/\.(zsh|bash|ksh)$|^\.?(bashrc|zshrc|profile|bash_profile)$|^gradlew$/i, 'Shell'],
  [/^(Cargo\.lock|Pipfile|poetry\.lock)$/i, 'TOML'],
  [/^\.(gitconfig|gitmodules|editorconfig|npmrc)$|\.(cfg|conf)$/i, 'Properties files'],
];

const loaded = new Map<string, LanguageSupport | null>();

function describe(fileName: string): LanguageDescription | null {
  const name = fileName.slice(Math.max(fileName.lastIndexOf('/'), fileName.lastIndexOf('\\')) + 1);
  const alias = ALIASES.find(([re]) => re.test(name));
  if (alias) return languages.find((l) => l.name === alias[1]) ?? null;
  return LanguageDescription.matchFilename(languages, name);
}

/** 已缓存时同步返回，否则返回 Promise；没有匹配的语言返回 null。 */
export function languageFor(fileName: string): LanguageSupport | null | Promise<LanguageSupport | null> {
  const d = describe(fileName);
  if (!d) return null;
  const hit = loaded.get(d.name);
  if (hit !== undefined) return hit;
  return d.load().then(
    (s) => (loaded.set(d.name, s), s),
    () => (loaded.set(d.name, null), null),
  );
}
