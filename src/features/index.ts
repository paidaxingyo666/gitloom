/** 收集各功能的 register.ts(x)：它们在导入时登记插槽、服务与动作。 */
const modules = import.meta.glob(['./*/register.ts', './*/register.tsx']);

/** 单个功能加载失败不影响其余功能，相应入口会保持禁用。 */
export async function loadFeatures(): Promise<void> {
  await Promise.all(Object.entries(modules).map(([path, load]) => load().catch((e) => console.error(`功能加载失败：${path}`, e))));
}
