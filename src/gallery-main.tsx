/**
 * 控件陈列页，仅开发时使用：vite 开发服务器打开 /gallery.html?gallery&theme=light&lang=en&platform=windows
 * 正式构建只打包 index.html，不会包含本入口。
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { installKeymap } from './actions/registry';
import { setLanguage } from './i18n';
import { platform } from './platform';
import './theme/base.css';
import { Gallery } from './ui/Gallery';
import { isModalOpen, useThemeKind } from './ui';

const q = new URLSearchParams(location.search);
if (q.has('gallery')) {
  const dark = q.get('theme') !== 'light';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.dataset.platform = platform;
  useThemeKind.setState({ dark });
  setLanguage(q.get('lang') === 'en' ? 'en' : 'zh');
  installKeymap(isModalOpen);
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <Gallery />
    </StrictMode>,
  );
}
