/** 由快捷键或按钮打开的面板弹窗。 */
import { create } from 'zustand';

export const usePopups = create<{ open: 'history' | 'options' | 'author' | null }>(() => ({ open: null }));
export const closePopup = () => usePopups.setState({ open: null });
