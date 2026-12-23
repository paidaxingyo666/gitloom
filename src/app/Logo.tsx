/** 应用标志：自绘的“织线”分支图，颜色取自令牌。 */
export function Logo({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 28 28" aria-hidden style={{ flex: 'none' }}>
      <rect width="28" height="28" rx="7" fill="var(--btn-primary-bg)" />
      <g fill="none" stroke="var(--btn-primary-fg)" strokeWidth="2" strokeLinecap="round">
        <path d="M9 8.5v11" />
        <path d="M19 10.5c0 5-10 3-10 8" />
      </g>
      <g fill="var(--btn-primary-fg)">
        <circle cx="9" cy="7" r="2.6" />
        <circle cx="19" cy="9" r="2.6" />
        <circle cx="9" cy="21" r="2.6" />
      </g>
    </svg>
  );
}
