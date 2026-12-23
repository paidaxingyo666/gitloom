import { useSettings } from '@/state/settings';
import { initials, projectColor } from './projectIdentity';
import './shellTokens.css';

/** 项目头像：渐变底 + 名称缩写。 */
export function Avatar({ path, name, size = 20 }: { path: string; name: string; size?: number }) {
  const color = useSettings((s) => projectColor(path, s.ui));
  return (
    <span className="avatar" data-project-color={color} aria-hidden style={{ width: size, height: size, borderRadius: size * 0.2, fontSize: (size * 11) / 20 }}>
      {initials(name)}
    </span>
  );
}
