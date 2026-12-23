//! 补丁解析：git / unified / context 三种格式，兼容邮件头与 IDEA 附加段。对应 `PatchReader`、`GitPatchParser`。
use super::{fragments, FilePatch, PatchHunk, PatchLine};
use crate::error::{Result, RpcError};
use crate::modules::content::encode_strict;
use crate::types::FileStatus;
use once_cell::sync::Lazy;
use regex::Regex;

static UNIFIED_HUNK: Lazy<Regex> = Lazy::new(|| Regex::new(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@").unwrap());
static CONTEXT_BEFORE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\*\*\* (\d+)(?:,(\d+))? \*\*\*\*$").unwrap());
static CONTEXT_AFTER: Lazy<Regex> = Lazy::new(|| Regex::new(r"^--- (\d+)(?:,(\d+))? ----$").unwrap());
static INDEX: Lazy<Regex> = Lazy::new(|| Regex::new(r"^index ([0-9a-fA-F]+)\.\.([0-9a-fA-F]+)(?: (\d+))?").unwrap());
static REVISION: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\(\s*revision\s+(\S+)\s*\)$").unwrap());

/// 单文件补丁及应用时需要的附加信息。
#[derive(Debug, Clone)]
pub struct Parsed {
    pub file: FilePatch,
    pub old_blob: Option<String>,
    pub new_blob: Option<String>,
    /// `--- a/x (revision abc)` 里的版本号。
    pub old_version: Option<String>,
    pub new_version: Option<String>,
    pub old_mode: Option<u32>,
    pub new_mode: Option<u32>,
    /// IDEA 附加段中内嵌的基准全文。
    pub base_text: Option<String>,
    /// IDEA 附加段中记录的文件编码。
    pub charset: Option<String>,
    /// 与 `file.hunks` 相同，但保留行尾 `\r`。仅当补丁行自带 `\r` 而头部没有时给出，此时 `\r` 是文件内容的一部分。
    pub exact: Option<Vec<PatchHunk>>,
    /// 旧、新内容是否以 BOM 开头；补丁不含首行时未知。BOM 本身已从补丁行中去掉。
    pub old_bom: Option<bool>,
    pub new_bom: Option<bool>,
    pub reversed: bool,
}

impl Parsed {
    fn new() -> Self {
        let file = FilePatch { old_path: None, new_path: None, status: FileStatus::Modified, binary: false, hunks: vec![], raw: String::new() };
        Self { file, old_blob: None, new_blob: None, old_version: None, new_version: None, old_mode: None, new_mode: None, base_text: None, charset: None, exact: None, old_bom: None, new_bom: None, reversed: false }
    }

    fn normalized(mut self) -> Self {
        let f = &mut self.file;
        match f.status {
            FileStatus::Added => {
                f.new_path = f.new_path.take().or(f.old_path.take());
                f.old_path = None;
            }
            FileStatus::Deleted => {
                f.old_path = f.old_path.take().or(f.new_path.take());
                f.new_path = None;
            }
            _ => {}
        }
        self
    }

    /// 符号链接或子模块，内容不是普通文本。
    pub fn is_special(&self) -> bool {
        [self.old_mode, self.new_mode].into_iter().flatten().any(|m| m & 0o170000 != 0o100000)
    }

    /// 补丁改动了可执行位时，应用后是否可执行。
    pub fn exec_change(&self) -> Option<bool> {
        self.new_mode.filter(|m| self.old_mode.is_some_and(|o| o != *m)).map(|m| m & 0o111 != 0)
    }

    /// 两侧的换行符不同，而不只是换行符之外的内容不同。
    pub fn eol_changed(&self) -> bool {
        // 没有换行符的末行本来就没有 `\r`，不参与判断。
        let side = |old: bool| {
            let mut kinds = [false; 2];
            for h in self.exact.iter().flatten() {
                let v: Vec<&str> = h.lines.iter().filter_map(|l| match l {
                    PatchLine::Remove(t) if old => Some(t.as_str()),
                    PatchLine::Add(t) if !old => Some(t.as_str()),
                    _ => None,
                }).collect();
                let bare = if old { h.old_no_newline } else { h.new_no_newline };
                v[..v.len() - (bare && !v.is_empty()) as usize].iter().for_each(|t| kinds[t.ends_with('\r') as usize] = true);
            }
            kinds
        };
        let (a, b) = (side(true), side(false));
        a.contains(&true) && b.contains(&true) && a != b
    }

    /// 由补丁拼出的整份旧/新内容的字节，用于新增与删除。编码表示不了内容时返回 None。
    pub fn whole_bytes(&self, old: bool) -> Option<Vec<u8>> {
        let (a, b) = fragments(self.exact.as_ref().unwrap_or(&self.file.hunks));
        let (text, bom) = if old { (a, self.old_bom) } else { (b, self.new_bom) };
        let label = self.charset.as_deref().filter(|c| encoding_rs::Encoding::for_label(c.as_bytes()).is_some()).unwrap_or("UTF-8");
        // UTF-16 没有 BOM 就无从识别。
        encode_strict(&text, label, bom == Some(true) || label.to_ascii_uppercase().starts_with("UTF-16"), "lf").ok()
    }

    /// 反向应用时的等价补丁。`file.raw` 保持原样，由使用者配合 `reversed` 处理。
    pub fn reverse(mut self) -> Self {
        use std::mem::swap;
        let f = &mut self.file;
        swap(&mut f.old_path, &mut f.new_path);
        f.status = match f.status {
            FileStatus::Added => FileStatus::Deleted,
            FileStatus::Deleted => FileStatus::Added,
            s => s,
        };
        if f.status == FileStatus::Copied {
            // 复制的逆操作是删除副本；内容核对需要完整原文，补丁里没有，按修改后的副本处理。
            f.status = FileStatus::Deleted;
        }
        for h in f.hunks.iter_mut().chain(self.exact.iter_mut().flatten()) {
            swap(&mut h.old_start, &mut h.new_start);
            swap(&mut h.old_lines, &mut h.new_lines);
            swap(&mut h.old_no_newline, &mut h.new_no_newline);
            let (mut out, mut added): (Vec<PatchLine>, Vec<PatchLine>) = (Vec::with_capacity(h.lines.len()), vec![]);
            for l in h.lines.drain(..) {
                match l {
                    PatchLine::Context(t) => {
                        out.append(&mut added);
                        out.push(PatchLine::Context(t));
                    }
                    PatchLine::Add(t) => out.push(PatchLine::Remove(t)),
                    PatchLine::Remove(t) => added.push(PatchLine::Add(t)),
                }
            }
            out.append(&mut added);
            h.lines = out;
        }
        swap(&mut self.old_blob, &mut self.new_blob);
        swap(&mut self.old_version, &mut self.new_version);
        swap(&mut self.old_mode, &mut self.new_mode);
        swap(&mut self.old_bom, &mut self.new_bom);
        // 内嵌的是正向基准，反向时它是结果而不是基准。
        self.base_text = None;
        self.reversed = !self.reversed;
        self
    }
}

fn syntax(line: usize) -> RpcError {
    RpcError::new("patchSyntax", format!("Malformed patch at line {}", line + 1)).with(serde_json::json!({"line": line + 1}))
}

pub fn parse_all(text: &str) -> Result<Vec<Parsed>> {
    let raw: Vec<&str> = text.strip_prefix('\u{feff}').unwrap_or(text).split('\n').collect();
    let mut p = Parser { lines: raw.iter().map(|l| l.strip_suffix('\r').unwrap_or(l)).collect(), raw, i: 0, base_text: None, charset: None };
    let mut out: Vec<Parsed> = vec![];
    while p.i < p.lines.len() {
        let line = p.lines[p.i];
        if line.starts_with("diff --git ") {
            let info = p.info();
            out.push(info.on(p.git()?));
        } else if line.starts_with("--- ") && p.at(1).is_some_and(|l| l.starts_with("+++ ")) {
            let info = p.info();
            out.push(info.on(p.plain(false)?.normalized()));
        } else if line.starts_with("*** ") && p.at(1).is_some_and(|l| l.starts_with("--- ")) && p.at(2).is_some_and(|l| l.starts_with("***************")) {
            let info = p.info();
            out.push(info.on(p.plain(true)?.normalized()));
        } else if line == "IDEA additional info:" {
            p.additional_info();
        } else {
            if line.starts_with("Index: ") {
                p.info();
            }
            p.i += 1;
        }
    }
    out.iter_mut().for_each(take_bom);
    if out.is_empty() {
        return Err(RpcError::new("notAPatch", "No patches found"));
    }
    Ok(out)
}

/// 本地文本与基准解码后都不带 BOM，补丁首行里的 U+FEFF 要去掉才对得上。
fn take_bom(p: &mut Parsed) {
    fn strip(hunks: &mut [PatchHunk]) -> (Option<bool>, Option<bool>) {
        let Some(h) = hunks.first_mut() else { return (None, None) };
        let known = (h.old_start == 0 && h.old_lines > 0, h.new_start == 0 && h.new_lines > 0);
        let mut bom = (known.0.then_some(false), known.1.then_some(false));
        let old = h.lines.iter().position(|l| !matches!(l, PatchLine::Add(_))).filter(|_| known.0);
        let new = h.lines.iter().position(|l| !matches!(l, PatchLine::Remove(_))).filter(|_| known.1);
        for i in [old, new.filter(|n| Some(*n) != old)].into_iter().flatten() {
            let (PatchLine::Context(t) | PatchLine::Remove(t) | PatchLine::Add(t)) = &mut h.lines[i];
            if t.starts_with('\u{feff}') {
                t.drain(..'\u{feff}'.len_utf8());
                if Some(i) == old {
                    bom.0 = Some(true);
                }
                if Some(i) == new {
                    bom.1 = Some(true);
                }
            }
        }
        bom
    }
    (p.old_bom, p.new_bom) = strip(&mut p.file.hunks);
    if let Some(h) = &mut p.exact {
        strip(h);
    }
    if let Some(t) = p.base_text.as_mut().filter(|t| t.starts_with('\u{feff}')) {
        t.drain(..'\u{feff}'.len_utf8());
    }
}

/// 文件补丁之前的附加信息。
struct Info {
    base_text: Option<String>,
    charset: Option<String>,
}

impl Info {
    fn on(self, mut p: Parsed) -> Parsed {
        (p.base_text, p.charset) = (self.base_text, self.charset);
        p
    }
}

struct Parser<'a> {
    raw: Vec<&'a str>,
    lines: Vec<&'a str>,
    i: usize,
    base_text: Option<String>,
    charset: Option<String>,
}

impl<'a> Parser<'a> {
    fn info(&mut self) -> Info {
        Info { base_text: self.base_text.take(), charset: self.charset.take() }
    }

    fn at(&self, n: usize) -> Option<&'a str> {
        self.lines.get(self.i + n).copied()
    }

    fn additional_info(&mut self) {
        self.i += 1;
        while let Some(name) = self.at(0).and_then(|l| l.strip_prefix("Subsystem:")) {
            self.i += 1;
            let mut body = vec![];
            if self.at(0) == Some("<+>") {
                self.i += 1;
            }
            while let Some(l) = self.at(0).and_then(|l| l.strip_prefix("<+>")) {
                body.push(l);
                self.i += 1;
            }
            if name.trim().ends_with("BaseRevisionTextPatchEP") && !body.is_empty() {
                self.base_text = Some(unescape_info(&body.concat()));
            } else if name.trim().ends_with("CharsetEP") && !body.is_empty() {
                self.charset = Some(unescape_info(&body.concat()).trim().to_string());
            }
        }
    }

    fn git(&mut self) -> Result<Parsed> {
        let mut v = Parsed::new();
        let start = self.i;
        let header = self.lines[self.i]["diff --git ".len()..].trim_end();
        self.i += 1;
        let (mut old, mut new) = split_header(header).unwrap_or_default();
        let mut created = None;
        let mut body = false;
        while let Some(l) = self.at(0) {
            if let Some(n) = l.strip_prefix("rename from ") {
                old = Some(unquote(n));
                v.file.status = FileStatus::Renamed;
            } else if let Some(n) = l.strip_prefix("rename to ") {
                new = Some(unquote(n));
                v.file.status = FileStatus::Renamed;
            } else if let Some(n) = l.strip_prefix("copy from ") {
                old = Some(unquote(n));
                v.file.status = FileStatus::Copied;
            } else if let Some(n) = l.strip_prefix("copy to ") {
                new = Some(unquote(n));
                v.file.status = FileStatus::Copied;
            } else if let Some(m) = l.strip_prefix("new file mode ") {
                v.new_mode = mode(m);
                v.file.status = FileStatus::Added;
            } else if let Some(m) = l.strip_prefix("deleted file mode ") {
                v.old_mode = mode(m);
                v.file.status = FileStatus::Deleted;
            } else if let Some(m) = l.strip_prefix("old mode ") {
                v.old_mode = mode(m);
            } else if let Some(m) = l.strip_prefix("new mode ") {
                v.new_mode = mode(m);
            } else if let Some(c) = INDEX.captures(l) {
                let id = |i: usize| Some(c[i].to_string()).filter(|h| h.bytes().any(|b| b != b'0'));
                v.old_blob = id(1);
                v.new_blob = id(2);
                if let Some(m) = c.get(3).and_then(|m| mode(m.as_str())) {
                    v.old_mode = Some(m);
                    v.new_mode = Some(m);
                }
            } else if l.starts_with("similarity index ") || l.starts_with("dissimilarity index ") {
                // 只影响显示。
            } else if l == "GIT binary patch" {
                v.file.binary = true;
                self.i += 1;
                self.skip_binary();
                break;
            } else if l.starts_with("Binary files ") || l.starts_with("Files ") {
                v.file.binary = true;
                self.i += 1;
                break;
            } else if l.starts_with("--- ") && self.at(1).is_some_and(|l| l.starts_with("+++ ")) {
                body = true;
                break;
            } else {
                break;
            }
            self.i += 1;
        }
        if body {
            let t = self.plain(false)?;
            // git 头里的名字对含空格的路径没有歧义，仅在缺失时用 ---/+++ 的名字。
            let (a, b) = (t.file.old_path, t.file.new_path);
            created = Some((a.is_none(), b.is_none()));
            if v.file.status != FileStatus::Renamed && v.file.status != FileStatus::Copied {
                old = a.or(old);
                new = b.or(new);
            }
            v.file.hunks = t.file.hunks;
            (v.old_version, v.new_version, v.exact) = (t.old_version, t.new_version, t.exact);
        }
        if v.file.status == FileStatus::Modified {
            match created {
                Some((true, false)) => v.file.status = FileStatus::Added,
                Some((false, true)) => v.file.status = FileStatus::Deleted,
                _ => {}
            }
        }
        let (old, new) = match (old, new) {
            (Some(a), Some(b)) => (a, b),
            (Some(a), None) | (None, Some(a)) => (a.clone(), a),
            (None, None) => return Err(syntax(start)),
        };
        v.file.old_path = Some(old).filter(|_| v.file.status != FileStatus::Added);
        v.file.new_path = Some(new).filter(|_| v.file.status != FileStatus::Deleted);
        if v.file.binary || v.is_special() {
            v.file.raw = self.lines[start..self.i].join("\n") + "\n";
        }
        Ok(v)
    }

    /// 二进制段由若干 `literal|delta` 块组成，每块以空行结束。
    fn skip_binary(&mut self) {
        while self.at(0).is_some_and(|l| l.starts_with("literal ") || l.starts_with("delta ")) {
            self.i += 1;
            while self.at(0).is_some_and(|l| !l.is_empty()) {
                self.i += 1;
            }
            if self.i < self.lines.len() {
                self.i += 1;
            }
        }
    }

    /// 从 `---`/`***` 文件头开始，读到最后一个 hunk 结束。
    fn plain(&mut self, context: bool) -> Result<Parsed> {
        let mut v = Parsed::new();
        let header_crlf = self.raw[self.i].ends_with('\r');
        let (old, ov) = file_name(self.lines[self.i], "a/");
        let (new, nv) = file_name(self.lines[self.i + 1], "b/");
        (v.old_version, v.new_version) = (ov, nv);
        self.i += 2;
        let body = self.i;
        if context {
            while self.at(0).is_some_and(|l| l.starts_with("***************")) {
                self.i += 1;
                v.file.hunks.push(self.context_hunk()?);
            }
        } else {
            while let Some(c) = self.at(0).and_then(|l| UNIFIED_HUNK.captures(l)) {
                v.file.hunks.push(self.unified_hunk(&c)?);
            }
        }
        if v.file.hunks.is_empty() {
            return Err(syntax(self.i));
        }
        if !context && !header_crlf && self.raw[body..self.i].iter().any(|l| l.ends_with('\r')) {
            // 块内容在 `lines` 里紧跟块头逐行排列，按同样的顺序换成未去掉 `\r` 的原文。
            let mut raw = self.raw[body..self.i].iter().filter(|l| !l.starts_with(['@', '\\']));
            let mut exact = v.file.hunks.clone();
            for l in exact.iter_mut().flat_map(|h| &mut h.lines) {
                let (PatchLine::Context(t) | PatchLine::Remove(t) | PatchLine::Add(t)) = l;
                let r = raw.next().copied().unwrap_or_default();
                // 空上下文行的前导空格可能已被邮件或编辑器去掉。
                *t = r.strip_prefix([' ', '+', '-']).unwrap_or(r).to_string();
            }
            v.exact = Some(exact);
        }
        if old.is_none() && new.is_none() {
            return Err(syntax(body - 2));
        }
        // 非 git 补丁没有新增/删除标记，按“唯一 hunk 的一侧为空”判断。
        let (h, single) = (&v.file.hunks[0], v.file.hunks.len() == 1);
        v.file.status = if old.is_none() || (single && h.old_start == 0 && h.old_lines == 0) {
            FileStatus::Added
        } else if new.is_none() || (single && h.new_start == 0 && h.new_lines == 0) {
            FileStatus::Deleted
        } else {
            FileStatus::Modified
        };
        v.file.old_path = old;
        v.file.new_path = new;
        Ok(v)
    }

    fn unified_hunk(&mut self, c: &regex::Captures) -> Result<PatchHunk> {
        let num = |i: usize| c.get(i).map_or(Ok(1), |m| m.as_str().parse::<usize>()).map_err(|_| syntax(self.i));
        let (old_start, old_lines, new_start, new_lines) = (num(1)?, num(2)?, num(3)?, num(4)?);
        let mut h = PatchHunk {
            old_start: zero_based(old_start, old_lines),
            old_lines,
            new_start: zero_based(new_start, new_lines),
            new_lines,
            lines: vec![],
            old_no_newline: false,
            new_no_newline: false,
        };
        self.i += 1;
        let (mut before, mut after) = (0, 0);
        while let Some(l) = self.at(0) {
            if l.starts_with('\\') {
                mark_no_newline(&mut h);
                self.i += 1;
                continue;
            }
            if before >= old_lines && after >= new_lines {
                break;
            }
            let line = match l.as_bytes().first() {
                None => PatchLine::Context(String::new()),
                Some(b' ') => PatchLine::Context(l[1..].into()),
                Some(b'+') => PatchLine::Add(l[1..].into()),
                Some(b'-') => PatchLine::Remove(l[1..].into()),
                _ => break,
            };
            before += !matches!(line, PatchLine::Add(_)) as usize;
            after += !matches!(line, PatchLine::Remove(_)) as usize;
            h.lines.push(line);
            self.i += 1;
        }
        // 行数与头部不符说明补丁被截断或手工改坏，按错误处理，避免只应用一半。
        if before != old_lines || after != new_lines {
            return Err(syntax(self.i.min(self.lines.len() - 1)));
        }
        Ok(h)
    }

    fn context_hunk(&mut self) -> Result<PatchHunk> {
        let range = |p: &Self, re: &Regex| -> Result<(usize, usize)> {
            let c = p.at(0).and_then(|l| re.captures(l)).ok_or_else(|| syntax(p.i))?;
            let s: usize = c[1].parse().map_err(|_| syntax(p.i))?;
            let e: usize = c.get(2).map_or(Ok(s), |m| m.as_str().parse()).map_err(|_| syntax(p.i))?;
            Ok((s, e))
        };
        let b = range(self, &CONTEXT_BEFORE)?;
        self.i += 1;
        let before = self.context_lines();
        let a = range(self, &CONTEXT_AFTER)?;
        self.i += 1;
        let after = self.context_lines();
        let text = |l: &str| l.get(2..).unwrap_or("").to_string();
        // 只有一侧有改动时另一侧可省略，此时上下文行取自有内容的一侧。
        let (x, y) = (&before, &after);
        let (mut i, mut j) = (0, 0);
        let mut h = PatchHunk { old_start: 0, old_lines: 0, new_start: 0, new_lines: 0, lines: vec![], old_no_newline: false, new_no_newline: false };
        while i < x.len() || j < y.len() {
            let (p, q) = (x.get(i).copied(), y.get(j).copied());
            if p.is_some_and(|l| l.starts_with('\\')) {
                h.old_no_newline = true;
                h.new_no_newline |= y.is_empty() && matches!(h.lines.last(), Some(PatchLine::Context(_)));
                i += 1;
            } else if q.is_some_and(|l| l.starts_with('\\')) {
                h.new_no_newline = true;
                h.old_no_newline |= x.is_empty() && matches!(h.lines.last(), Some(PatchLine::Context(_)));
                j += 1;
            } else if let Some(l) = p.filter(|l| l.starts_with('-')) {
                h.lines.push(PatchLine::Remove(text(l)));
                i += 1;
            } else if let Some(l) = q.filter(|l| l.starts_with('+')) {
                h.lines.push(PatchLine::Add(text(l)));
                j += 1;
            } else if let Some(l) = p.filter(|l| l.starts_with('!')) {
                h.lines.push(PatchLine::Remove(text(l)));
                i += 1;
            } else if let Some(l) = q.filter(|l| l.starts_with('!')) {
                h.lines.push(PatchLine::Add(text(l)));
                j += 1;
            } else if let Some(l) = p.or(q) {
                if p.is_some() && q.is_some() && p != q {
                    return Err(syntax(self.i - 1));
                }
                h.lines.push(PatchLine::Context(text(l)));
                i += p.is_some() as usize;
                j += q.is_some() as usize;
            }
        }
        h.old_lines = h.lines.iter().filter(|l| !matches!(l, PatchLine::Add(_))).count();
        h.new_lines = h.lines.iter().filter(|l| !matches!(l, PatchLine::Remove(_))).count();
        h.old_start = zero_based(b.0, h.old_lines);
        h.new_start = zero_based(a.0, h.new_lines);
        Ok(h)
    }

    fn context_lines(&mut self) -> Vec<&'a str> {
        let start = self.i;
        while self.at(0).is_some_and(|l| ["  ", "+ ", "- ", "! ", "\\ "].iter().any(|p| l.starts_with(p)) || matches!(l, " " | "+" | "-" | "!")) {
            self.i += 1;
        }
        self.lines[start..self.i].to_vec()
    }
}

/// 行数为 0 时补丁里写的是“插入点之前的行号”，本身就是从 0 开始的位置。
fn zero_based(start: usize, lines: usize) -> usize {
    if lines == 0 {
        start
    } else {
        start.saturating_sub(1)
    }
}

fn mark_no_newline(h: &mut PatchHunk) {
    match h.lines.last() {
        Some(PatchLine::Remove(_)) => h.old_no_newline = true,
        Some(PatchLine::Add(_)) => h.new_no_newline = true,
        Some(PatchLine::Context(_)) => (h.old_no_newline, h.new_no_newline) = (true, true),
        None => {}
    }
}

fn mode(s: &str) -> Option<u32> {
    u32::from_str_radix(s.trim(), 8).ok()
}

/// 解析 `---`/`+++` 行的文件名与版本信息。
fn file_name(line: &str, prefix: &str) -> (Option<String>, Option<String>) {
    let s = &line[4..];
    let (name, ver) = if s.starts_with('"') {
        let end = quoted_len(s).unwrap_or(s.len());
        s.split_at(end)
    } else if let Some(p) = s.find('\t') {
        s.split_at(p)
    } else if let Some(p) = s.find(" (").or_else(|| s.find(" \t")) {
        s.split_at(p)
    } else {
        (s, "")
    };
    let name = unquote(name.trim_end());
    let ver = REVISION.captures(ver.trim()).map(|c| c[1].to_string());
    if name == "/dev/null" {
        return (None, ver);
    }
    (Some(name.strip_prefix(prefix).unwrap_or(&name).to_string()), ver)
}

/// 从 `diff --git` 行取两侧路径。未加引号且含空格时，只有两侧同名才能无歧义拆分。
fn split_header(h: &str) -> Option<(Option<String>, Option<String>)> {
    let strip = |s: &str, p: &str| Some(s.strip_prefix(p).unwrap_or(s).to_string());
    if h.starts_with('"') {
        let n = quoted_len(h)?;
        return Some((strip(&unquote(&h[..n]), "a/"), strip(&unquote(h[n..].trim_start()), "b/")));
    }
    if let Some(q) = h.find(" \"") {
        return Some((strip(&h[..q], "a/"), strip(&unquote(&h[q + 1..]), "b/")));
    }
    let same = h.match_indices(' ').find_map(|(i, _)| {
        let (a, b) = (&h[..i], &h[i + 1..]);
        let (x, y) = (a.strip_prefix("a/").unwrap_or(a), b.strip_prefix("b/").unwrap_or(b));
        (x == y).then(|| x.to_string())
    });
    if let Some(n) = same {
        return Some((Some(n.clone()), Some(n)));
    }
    let i = h.find(" b/").or_else(|| h.find(' '))?;
    Some((strip(&h[..i], "a/"), strip(&h[i + 1..], "b/")))
}

fn quoted_len(s: &str) -> Option<usize> {
    let b = s.as_bytes();
    let mut i = 1;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2,
            b'"' => return Some(i + 1),
            _ => i += 1,
        }
    }
    None
}

/// 还原 git 的 C 风格引号路径；八进制转义是 UTF-8 字节。
pub fn unquote(s: &str) -> String {
    let Some(q) = s.strip_prefix('"').and_then(|s| s.strip_suffix('"')) else { return s.to_string() };
    let b = q.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] != b'\\' || i + 1 == b.len() {
            out.push(b[i]);
            i += 1;
            continue;
        }
        let oct = b.get(i + 1..i + 4).filter(|d| d[0] <= b'3' && d.iter().all(|c| (b'0'..=b'7').contains(c)));
        if let Some(d) = oct {
            out.push((d[0] - b'0') * 64 + (d[1] - b'0') * 8 + (d[2] - b'0'));
            i += 4;
            continue;
        }
        out.push(match b[i + 1] {
            b'a' => 7,
            b'b' => 8,
            b't' => b'\t',
            b'n' => b'\n',
            b'v' => 11,
            b'f' => 12,
            b'r' => b'\r',
            c => c,
        });
        i += 2;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 与 git（`core.quotepath=false`）一致：含控制字符、引号、反斜杠时加引号。
pub fn quote(s: &str) -> String {
    if !s.bytes().any(|b| b < 0x20 || b == 0x7f || b == b'"' || b == b'\\') {
        return s.to_string();
    }
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\t' => out.push_str("\\t"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            c if (c as u32) < 0x20 || c as u32 == 0x7f => out.push_str(&format!("\\{:03o}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// IDEA 附加段的转义（`StringUtil.escapeStringCharacters`）。
fn unescape_info(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut it = s.chars();
    let mut pending: Vec<u16> = vec![];
    while let Some(c) = it.next() {
        let c = if c == '\\' {
            match it.next() {
                Some('n') => '\n',
                Some('r') => '\r',
                Some('t') => '\t',
                Some('b') => '\u{8}',
                Some('f') => '\u{c}',
                Some('u') => {
                    let hex: String = it.by_ref().take(4).collect();
                    pending.push(u16::from_str_radix(&hex, 16).unwrap_or(0xFFFD));
                    continue;
                }
                Some(c) => c,
                None => '\\',
            }
        } else {
            c
        };
        if !pending.is_empty() {
            out.push_str(&String::from_utf16_lossy(&std::mem::take(&mut pending)));
        }
        out.push(c);
    }
    out.push_str(&String::from_utf16_lossy(&pending));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quoting_roundtrip() {
        for s in ["a b.txt", "中文\"引号\".txt", "tab\there\\x", "\u{1}"] {
            assert_eq!(unquote(&quote(s)), s);
        }
        assert_eq!(unquote("\"\\346\\261\\211.txt\""), "汉.txt");
        assert_eq!(quote("中 文"), "中 文");
    }

    #[test]
    fn git_headers() {
        let p = &parse_all("diff --git a/x y.txt b/x y.txt\nold mode 100644\nnew mode 100755\n").unwrap()[0];
        assert_eq!((p.file.old_path.as_deref(), p.new_mode), (Some("x y.txt"), Some(0o100755)));
        let p = &parse_all("diff --git a/a b b/c d\nsimilarity index 100%\nrename from a b\nrename to c d\n").unwrap()[0];
        assert_eq!((p.file.old_path.as_deref(), p.file.new_path.as_deref(), &p.file.status), (Some("a b"), Some("c d"), &FileStatus::Renamed));
        let p = &parse_all("diff --git a/n b/n\nnew file mode 100644\nindex 0000000..e69de29\n").unwrap()[0];
        assert_eq!((&p.file.old_path, p.file.new_path.as_deref(), &p.old_blob), (&None, Some("n"), &None));
    }

    #[test]
    fn unified_with_mail_header_and_versions() {
        let t = "Subject: [PATCH] m\n---\nIndex: d/a.txt\n====\n--- d/a.txt\t(revision abc123)\r\n+++ d/a.txt\t(revision )\r\n@@ -1,2 +1,3 @@ fn\r\n a\r\n+x\r\n\r\n\\ No newline at end of file\r\n";
        let p = &parse_all(t).unwrap()[0];
        assert_eq!((p.old_version.as_deref(), &p.new_version, &p.exact), (Some("abc123"), &None, &None));
        let h = &p.file.hunks[0];
        assert_eq!(h.lines, [PatchLine::Context("a".into()), PatchLine::Add("x".into()), PatchLine::Context("".into())]);
        assert!(h.old_no_newline && h.new_no_newline);
    }

    #[test]
    fn additional_info_base_text() {
        let t = "Index: a\nIDEA additional info:\nSubsystem: com.intellij.openapi.diff.impl.patch.BaseRevisionTextPatchEP\n<+>one\\ntwo \\\"q\\\"\\u6c49\\n\nSubsystem: com.intellij.openapi.diff.impl.patch.CharsetEP\n<+>UTF-8\n===\n--- a/a\n+++ b/a\n@@ -1,1 +1,1 @@\n-one\n+1\n";
        let p = &parse_all(t).unwrap()[0];
        assert_eq!((p.base_text.as_deref(), p.charset.as_deref()), (Some("one\ntwo \"q\"汉\n"), Some("UTF-8")));
    }

    #[test]
    fn context_format() {
        let t = "*** a.txt\t2020\n--- a.txt\t2021\n***************\n*** 1,4 ****\n  a\n! b\n  c\n- d\n--- 1,4 ----\n  a\n! B\n  c\n+ e\n***************\n*** 10,11 ****\n--- 10,12 ----\n  x\n+ y\n  z\n";
        let p = &parse_all(t).unwrap()[0].file;
        assert_eq!(p.hunks.len(), 2);
        assert_eq!((p.hunks[0].old_lines, p.hunks[0].new_lines), (4, 4));
        assert_eq!((p.hunks[1].old_start, p.hunks[1].old_lines, p.hunks[1].new_lines), (9, 2, 3));
    }

    #[test]
    fn errors() {
        assert_eq!(parse_all("hello\n").unwrap_err().code, "notAPatch");
        assert_eq!(parse_all("").unwrap_err().code, "notAPatch");
        // 被截断的 hunk 不能只应用一半
        assert_eq!(parse_all("--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n a\n-b\n").unwrap_err().code, "patchSyntax");
    }

    #[test]
    fn reverse_twice_is_identity() {
        let t = "--- a/x\n+++ b/x\n@@ -1,3 +1,4 @@\n a\n-b\n-c\n+d\n+e\n+f\n\\ No newline at end of file\n";
        let p = parse_all(t).unwrap().remove(0);
        assert_eq!(p.clone().reverse().reverse().file, p.file);
        let r = p.reverse();
        assert_eq!(super::super::apply_to_text("a\nd\ne\nf", &r.file).as_deref(), Some("a\nb\nc\n"));
    }
}
