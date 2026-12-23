/** 图标：name 对应 src/ui/icons/<name>.svg，暗色主题自动用 <name>_dark.svg。 */
import type { CSSProperties } from 'react';
import { create } from 'zustand';

const files = import.meta.glob('./icons/*.svg', { query: '?raw', eager: true, import: 'default' }) as Record<string, string>;
const raw = new Map(Object.entries(files).map(([p, s]) => [p.slice('./icons/'.length, -'.svg'.length), s]));
const cache = new Map<string, { url: string; w: number; h: number }>();

/** 当前是否暗色；由主题模块设置。 */
export const useThemeKind = create<{ dark: boolean }>(() => ({ dark: true }));

function load(name: string, dark: boolean) {
  const key = `${name}:${dark}`;
  let hit = cache.get(key);
  if (!hit) {
    let svg = (dark && raw.get(`${name}_dark`)) || raw.get(name);
    if (!svg) {
      if (import.meta.env?.DEV) console.warn(`missing icon: ${name}`);
      return null;
    }
    // 与 ManyIslandsDark.theme.json 的 icons.ColorPalette 一致。
    if (dark) svg = svg.replaceAll(/#CED0D6/gi, '#C3C5CB');
    const size = /<svg[^>]*\bwidth="([\d.]+)"[^>]*\bheight="([\d.]+)"/.exec(svg);
    hit = { url: `url("data:image/svg+xml,${encodeURIComponent(svg)}")`, w: size ? +size[1] : 16, h: size ? +size[2] : 16 };
    cache.set(key, hit);
  }
  return hit;
}

export const hasIcon = (name: string) => raw.has(name);

export interface IconProps {
  name: string;
  /** 缺省用 SVG 自身尺寸。 */
  size?: number;
  disabled?: boolean;
  title?: string;
  className?: string;
  style?: CSSProperties;
}

export function Icon({ name, size, disabled, title, className, style }: IconProps) {
  const dark = useThemeKind((s) => s.dark);
  const i = load(name, dark);
  return (
    <span
      className={className ? `icon ${className}` : 'icon'}
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      title={title}
      style={{
        display: 'inline-block',
        flex: 'none',
        width: size ?? i?.w ?? 16,
        height: size ?? i?.h ?? 16,
        background: i ? `${i.url} center / contain no-repeat` : undefined,
        opacity: disabled ? 0.4 : undefined,
        ...style,
      }}
    />
  );
}

const EXT: Record<string, string> = {
  js: 'ft_javaScript', mjs: 'ft_javaScript', cjs: 'ft_javaScript', jsx: 'ft_javaScript', ts: 'ft_typeScript', tsx: 'ft_typeScript', mts: 'ft_typeScript', cts: 'ft_typeScript',
  json: 'ft_json', java: 'ft_java', class: 'ft_javaClass', css: 'ft_css', scss: 'ft_css', less: 'ft_css', html: 'ft_html', htm: 'ft_html',
  xhtml: 'ft_xhtml', xml: 'ft_xml', xsd: 'ft_xsd', yml: 'ft_yaml', yaml: 'ft_yaml', md: 'ft_text', txt: 'ft_text', csv: 'ft_csv',
  sh: 'ft_shell', bash: 'ft_shell', zsh: 'ft_shell', bat: 'ft_shell', cmd: 'ft_shell', ps1: 'ft_shell', properties: 'ft_properties',
  ini: 'ft_config', toml: 'ft_config', conf: 'ft_config', cfg: 'ft_config', lock: 'ft_config', pl: 'ft_perl', jsp: 'ft_jsp',
  zip: 'ft_archive', gz: 'ft_archive', tar: 'ft_archive', jar: 'ft_archive', '7z': 'ft_archive', rar: 'ft_archive',
  png: 'ft_image', jpg: 'ft_image', jpeg: 'ft_image', gif: 'ft_image', svg: 'ft_image', webp: 'ft_image', ico: 'ft_image', bmp: 'ft_image',
  ttf: 'ft_font', otf: 'ft_font', woff: 'ft_font', woff2: 'ft_font', patch: 'ft_patch', diff: 'ft_patch', map: 'ft_sourceMap',
  bin: 'ft_binaryData', exe: 'ft_binaryData', dll: 'ft_binaryData', so: 'ft_binaryData', dylib: 'ft_binaryData', http: 'ft_http',
};
const NAME: Record<string, string> = { '.gitignore': 'ft_gitignore', '.gitattributes': 'ft_gitignore', '.editorconfig': 'ft_editorConfig', 'manifest.mf': 'ft_manifest' };

/** 按文件名取文件类型图标。 */
export function fileIcon(path: string): string {
  const n = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  return NAME[n] ?? EXT[n.slice(n.lastIndexOf('.') + 1)] ?? 'ft_anyType';
}

export function FileIcon({ path, className }: { path: string; className?: string }) {
  return <Icon name={fileIcon(path)} className={className} />;
}
