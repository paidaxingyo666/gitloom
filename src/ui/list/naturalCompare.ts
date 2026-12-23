/** 文件名自然序：数字按数值比较，先忽略大小写，相同再区分大小写。 */
export function naturalCompare(a: string, b: string): number {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  let i = 0;
  let j = 0;
  while (i < la.length && j < lb.length) {
    const ca = la.charCodeAt(i);
    const cb = lb.charCodeAt(j);
    if (digit(ca) && digit(cb)) {
      let ia = i;
      let jb = j;
      while (la.charCodeAt(ia) === 48) ia++;
      while (lb.charCodeAt(jb) === 48) jb++;
      let ea = ia;
      let eb = jb;
      while (digit(la.charCodeAt(ea))) ea++;
      while (digit(lb.charCodeAt(eb))) eb++;
      if (ea - ia !== eb - jb) return ea - ia - (eb - jb);
      for (let k = 0; k < ea - ia; k++) {
        const d = la.charCodeAt(ia + k) - lb.charCodeAt(jb + k);
        if (d) return d;
      }
      i = ea;
      j = eb;
    } else {
      if (ca !== cb) return ca - cb;
      i++;
      j++;
    }
  }
  return la.length - i - (lb.length - j) || (a < b ? -1 : a > b ? 1 : 0);
}

const digit = (c: number) => c >= 48 && c <= 57;
