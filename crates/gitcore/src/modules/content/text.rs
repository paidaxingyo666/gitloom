//! 文本写回：保持原编码、BOM 与换行；混合换行的文件只改动过的行才会变。
use crate::error::{Result, RpcError};
use crate::modules::changes::tracker::Src;
use crate::modules::content::TextPair;
use crate::modules::diff::line_hunks;
use crate::selection::split_lines;
use crate::util::{decode_text, encode_text, DecodedText};

/// 按指定编码解码。HEAD 与工作区各自猜测编码可能得到不同结果，会让整篇文本显示为改动。
pub fn decode_as(bytes: &[u8], encoding: &str) -> DecodedText {
    let d = decode_text(bytes);
    if d.bom || d.encoding == encoding || std::str::from_utf8(bytes).is_ok() {
        return d;
    }
    let Some(enc) = encoding_rs::Encoding::for_label(encoding.as_bytes()) else { return d };
    let (raw, bad) = enc.decode_without_bom_handling(bytes);
    if bad || enc.encode(&raw).0 != bytes {
        return d;
    }
    DecodedText { text: raw.replace("\r\n", "\n").replace('\r', "\n"), encoding: enc.name().into(), bom: false, eol: d.eol, lossy: false }
}

/// 编码；遇到目标编码无法表示的字符时报错，而不是悄悄写成替代字符。
pub fn encode_strict(text: &str, encoding: &str, bom: bool, eol: &str) -> Result<Vec<u8>> {
    let Some(enc) = encoding_rs::Encoding::for_label(encoding.as_bytes()) else {
        return Err(RpcError::invalid(format!("Unknown encoding {encoding}")));
    };
    let wide = enc == encoding_rs::UTF_16LE || enc == encoding_rs::UTF_16BE;
    if !wide && enc != encoding_rs::UTF_8 && enc.encode(text).2 {
        return Err(RpcError::new("unencodable", format!("Text cannot be represented in {encoding}")));
    }
    Ok(encode_text(text, encoding, bom, eol))
}

fn is_wide(encoding: &str) -> bool {
    encoding.starts_with("UTF-16")
}

/// 按行切开原始字节：各行内容（不含换行符，与按 `\n` 切行的结果逐行对应）与各行的换行符（最后一行没有）。
/// 支持的多字节编码里，后续字节都不会是 CR 或 LF，因此无需解码。
fn raw_lines<'a>(bytes: &'a [u8], d: &DecodedText) -> (Vec<&'a [u8]>, Vec<&'static str>) {
    let body = &bytes[if d.bom { encoding_rs::Encoding::for_bom(bytes).map_or(0, |x| x.1) } else { 0 }..];
    let (step, be) = (if is_wide(&d.encoding) { 2 } else { 1 }, d.encoding == "UTF-16BE");
    let unit = |i: usize| match body.get(i..i + step) {
        Some([b]) => *b as u16,
        Some([a, b]) => if be { u16::from_be_bytes([*a, *b]) } else { u16::from_le_bytes([*a, *b]) },
        _ => 0,
    };
    let (mut lines, mut eols) = (vec![], vec![]);
    let (mut start, mut i) = (0, 0);
    while i < body.len() {
        let eol = match unit(i) {
            0x0D if unit(i + step) == 0x0A => "\r\n",
            0x0D => "\r",
            0x0A => "\n",
            _ => {
                i += step;
                continue;
            }
        };
        lines.push(&body[start..i]);
        eols.push(eol);
        i += eol.len() * step;
        start = i;
    }
    lines.push(&body[start.min(body.len())..]);
    (lines, eols)
}

fn terminators(bytes: &[u8], d: &DecodedText) -> Vec<&'static str> {
    raw_lines(bytes, d).1
}

fn join(lines: impl Iterator<Item = (String, Option<&'static str>)>) -> String {
    let mut out = String::new();
    let mut prev: Option<&'static str> = None;
    let mut first = true;
    for (l, t) in lines {
        if !first {
            out.push_str(prev.unwrap_or("\n"));
        }
        out.push_str(&l);
        // 没有自己换行符的行（原文件末行或新行）沿用上一行的。
        prev = t.or(prev);
        first = false;
    }
    out
}

/// 合成结果写回工作区（部分回滚）：没有回滚的行保持工作区原有的字节。
pub fn compose_bytes(p: &TextPair, lines: &[Src]) -> Result<Vec<u8>> {
    splice(p, lines, false)
}

/// 合成结果作为新的提交内容（部分提交）：没有选中的行保持基准版本原有的字节。
pub fn compose_onto_base(p: &TextPair, lines: &[Src]) -> Result<Vec<u8>> {
    splice(p, lines, true)
}

/// 逐行拼接原始字节，不经过解码再编码：两侧可能是不同编码（删掉仅有的中文后就只剩 ASCII），
/// 用任何一侧的编码写另一侧的行都可能改坏没有选中的内容。
fn splice(p: &TextPair, lines: &[Src], onto_base: bool) -> Result<Vec<u8>> {
    // 目标一侧没有内容时，编码、BOM 与换行只能取自另一侧。
    let base_format = if onto_base { !p.base_raw.is_empty() } else { p.work_raw.is_empty() };
    let (f, f_raw, other) = if base_format { (&p.base, &p.base_raw, &p.work) } else { (&p.work, &p.work_raw, &p.base) };
    let encoding = if f_raw.is_ascii() && !f.bom && !is_wide(&other.encoding) { &other.encoding } else { &f.encoding };
    let uniform = |d: &DecodedText| match d.eol.as_str() {
        "lf" => Some("\n"),
        "crlf" => Some("\r\n"),
        "cr" => Some("\r"),
        _ => None,
    };
    let (eol, fallback) = (uniform(f), uniform(other).unwrap_or("\n"));

    let base = (raw_lines(&p.base_raw, &p.base), split_lines(&p.base.text), &p.base);
    let work = (raw_lines(&p.work_raw, &p.work), split_lines(&p.work.text), &p.work);
    let same = if onto_base { vec![] } else { unchanged(p, base.1.len()) };
    let mut out = match encoding_rs::Encoding::for_bom(f_raw) {
        Some((_, n)) if f.bom => f_raw[..n].to_vec(),
        _ => vec![],
    };
    let mut prev = None;
    for (n, s) in lines.iter().enumerate() {
        if n > 0 {
            out.extend(encode_strict(eol.or(prev).unwrap_or(fallback), encoding, false, "lf")?);
        }
        let (((raw, eols), text, d), i) = match *s {
            Src::Base(i) => match same.get(i).copied().flatten() {
                Some(j) => (&work, j),
                None => (&base, i),
            },
            Src::Work(i) => (&work, i),
        };
        let portable = raw[i].is_ascii() && !is_wide(&d.encoding) && !is_wide(encoding);
        if portable || d.encoding == *encoding {
            out.extend_from_slice(raw[i]);
        } else if text[i].contains('\u{FFFD}') {
            return Err(RpcError::new("unencodable", format!("Text cannot be represented in {encoding}")));
        } else {
            out.extend(encode_strict(text[i], encoding, false, "lf")?);
        }
        // 没有自己换行符的行（原文件末行）沿用上一行的。
        prev = eols.get(i).copied().or(prev);
    }
    Ok(out)
}

/// 基准各行在工作区中对应的未改动行。
fn unchanged(p: &TextPair, base_len: usize) -> Vec<Option<usize>> {
    let mut out = vec![None; base_len];
    let (mut bi, mut wi) = (0, 0);
    for (b, w) in line_hunks(&p.base.text, &p.work.text).into_iter().chain([((base_len, base_len), (0, 0))]) {
        for i in bi..b.0 {
            out[i] = Some(wi + i - bi);
        }
        (bi, wi) = (b.1, w.1);
    }
    out
}

/// 写回编辑后的文本；旧内容无法无损解码时拒绝。`eol` 为 mixed 时参照旧内容保留未改动行的换行符。
pub fn encode_like(text: &str, encoding: &str, bom: bool, eol: &str, old: Option<&[u8]>) -> Result<Vec<u8>> {
    // 界面拿到的文本里那些字节已变成替代字符，写回会改坏用户没碰过的行。
    if old.is_some_and(|b| decode_text(b).lossy) {
        return Err(RpcError::new("lossyText", "File contains bytes that cannot be represented as text"));
    }
    let (Some(old), "mixed") = (old, eol) else {
        return encode_strict(text, encoding, bom, eol);
    };
    let d = decode_as(old, encoding);
    let terms = terminators(old, &d);
    let new = split_lines(text);
    let mut own: Vec<Option<&'static str>> = vec![None; new.len()];
    let (mut oi, mut ni) = (0, 0);
    let end = (split_lines(&d.text).len(), new.len());
    for (o, n) in line_hunks(&d.text, text).into_iter().chain([((end.0, end.0), (end.1, end.1))]) {
        for k in 0..n.0 - ni {
            own[ni + k] = terms.get(oi + k).copied();
        }
        // 块内逐行对应的部分也保留原换行。
        for k in 0..(o.1 - o.0).min(n.1 - n.0) {
            own[n.0 + k] = terms.get(o.0 + k).copied();
        }
        (oi, ni) = (o.1, n.1);
    }
    let text = join(new.iter().zip(own).map(|(l, t)| (l.to_string(), t)));
    encode_strict(&text, encoding, bom, "lf")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::changes::tracker::{compose, whole};
    use crate::types::LineSelection;

    #[test]
    fn mixed_eol_is_preserved_on_untouched_lines() {
        let old = b"a\r\nb\nc\r\nd\n";
        assert_eq!(encode_like("a\nB\nc\nnew\nd\n", "UTF-8", false, "mixed", Some(old)).unwrap(), b"a\r\nB\nc\r\nnew\r\nd\n");
        assert_eq!(encode_like("a\nb\nc\nd\n", "UTF-8", false, "mixed", Some(old)).unwrap(), old);
    }

    #[test]
    fn partial_bytes_keep_encoding_bom_and_eol() {
        let base = b"\xEF\xBB\xBFa\r\nb\r\nc\r\n".to_vec();
        let work = b"\xEF\xBB\xBFA\r\nb\r\nC\r\n".to_vec();
        let p = TextPair::new(base, work).unwrap();
        let sel = LineSelection { base: vec![(0, 1)], work: vec![(0, 1)], work_hash: String::new() };
        let c = compose(4, &whole(&p.base.text, &p.work.text, ""), &sel, true);
        assert_eq!(compose_bytes(&p, &c.lines).unwrap(), b"\xEF\xBB\xBFA\r\nb\r\nc\r\n");

        let p = TextPair::new(b"a\r\nb\nc\r\n".to_vec(), b"A\r\nb\nC\r\n".to_vec()).unwrap();
        let c = compose(4, &whole(&p.base.text, &p.work.text, ""), &sel, true);
        assert_eq!(compose_bytes(&p, &c.lines).unwrap(), b"A\r\nb\nc\r\n");
    }

    /// 每行直接取自原始字节：未选中的行编码、换行都不变。
    #[test]
    fn partial_bytes_keep_other_encoding() {
        let gbk = |s: &str| encoding_rs::GBK.encode(s).0.into_owned();
        let pick = |p: &TextPair, base: &[(usize, usize)], work: &[(usize, usize)], selected: bool| {
            let sel = LineSelection { base: base.to_vec(), work: work.to_vec(), work_hash: String::new() };
            compose(split_lines(&p.base.text).len(), &whole(&p.base.text, &p.work.text, ""), &sel, selected).lines
        };
        // 工作区删掉仅有的中文行后只剩 ASCII。
        let base = gbk("int a;\n// 这是中文注释内容\nint b;\nint c;\n");
        let p = TextPair::new(base.clone(), b"int A;\nint b;\nint c;\n".to_vec()).unwrap();
        let hunks = line_hunks(&p.base.text, &p.work.text);
        assert_eq!(hunks, [((0, 2), (0, 1))]);
        assert_eq!(compose_onto_base(&p, &pick(&p, &[(0, 1)], &[(0, 1)], true)).unwrap(), gbk("// 这是中文注释内容\nint A;\nint b;\nint c;\n"));
        assert_eq!(compose_bytes(&p, &pick(&p, &[(1, 2)], &[], false)).unwrap(), gbk("// 这是中文注释内容\nint A;\nint b;\nint c;\n"));

        // 整份转成 UTF-8、CRLF 后只提交一行：基准的编码与换行不变，选中的行按基准编码写入。
        let work = "int a;\r\n// 这是中文注释内容\r\nint b;\r\nint 丙;\r\n".as_bytes().to_vec();
        let p = TextPair::new(base, work.clone()).unwrap();
        let sel = pick(&p, &[(3, 4)], &[(3, 4)], true);
        assert_eq!(compose_onto_base(&p, &sel).unwrap(), gbk("int a;\n// 这是中文注释内容\nint b;\nint 丙;\n"));
        // 回滚这一行时，其余行保持工作区的样子。
        let sel = pick(&p, &[(3, 4)], &[(3, 4)], false);
        assert_eq!(compose_bytes(&p, &sel).unwrap(), "int a;\r\n// 这是中文注释内容\r\nint b;\r\nint c;\r\n".as_bytes());

        // UTF-16 按双字节切行，0x0A 出现在其他字符里也不会误切。
        let utf16 = |s: &str| encode_text(s, "UTF-16LE", true, "crlf");
        let p = TextPair::new(utf16("a\nਊ中\nc\n"), utf16("A\nਊ中\nC\n")).unwrap();
        assert_eq!(compose_onto_base(&p, &pick(&p, &[(0, 1)], &[(0, 1)], true)).unwrap(), utf16("A\nਊ中\nc\n"));

        // 新文件没有基准，格式取自工作区；末行没有换行符时不凭空添加。
        let p = TextPair::new(vec![], b"\xEF\xBB\xBFa\r\nb".to_vec()).unwrap();
        assert_eq!(compose_onto_base(&p, &pick(&p, &[(0, 1)], &[(0, 2)], true)).unwrap(), b"\xEF\xBB\xBFa\r\nb");
    }

    #[test]
    fn unencodable_is_an_error() {
        assert_eq!(encode_strict("中文", "windows-1252", false, "lf").unwrap_err().code, "unencodable");
        assert!(encode_strict("中文", "GBK", false, "lf").is_ok());
    }
}
