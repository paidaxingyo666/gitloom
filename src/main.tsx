import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import { platform } from './platform';
import './theme/base.css';

// 设置读取完成前先按系统外观上色，避免首帧闪烁。
const root = document.documentElement;
root.dataset.platform = platform;
root.dataset.theme = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
