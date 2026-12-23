/** “Protected branches” 输入：正则以分号分隔。 */
export function parsePatterns(text: string): { list: string[]; invalid: string | null } {
  const list = text.split(';').map((s) => s.trim()).filter(Boolean);
  const invalid = list.find((p) => {
    try {
      new RegExp(p);
      return false;
    } catch {
      return true;
    }
  });
  return { list, invalid: invalid ?? null };
}
