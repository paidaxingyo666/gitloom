/** 校验失败后把焦点放回出错的输入框：错误说明只随焦点或悬停显示。等一帧是因为检查期间输入框可能被禁用。 */
export const focusField = (id: string) => void requestAnimationFrame(() => document.getElementById(id)?.focus());
