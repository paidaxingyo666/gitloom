//! 签名时在应用内输入 GPG 口令。
//!
//! 从图形界面启动的 git 没有终端，gpg-agent 只配置了终端版 pinentry 时无法询问口令，签名必然失败。
//! 会产生提交或标签的命令把 `gpg.program` 指向应用自身：先原样运行用户的 gpg，已缓存的口令和图形版
//! pinentry 因此照常生效；只有 gpg 报告无法弹出 pinentry 时，才由应用询问，再以 loopback 方式重试。
//! 不改动用户的 gpg-agent.conf。
use std::io::{Read, Write};
use std::process::{Command, ExitStatus, Stdio};

/// 会创建提交或标签对象的命令。
pub fn may_sign(command: &str) -> bool {
    matches!(command, "commit" | "commit-tree" | "merge" | "pull" | "rebase" | "cherry-pick" | "revert" | "am" | "tag")
}

/// git 调用 gpg 时的首个参数：签名与校验。
pub fn is_gpg_call(args: &[String]) -> bool {
    args.get(1).is_some_and(|a| a.starts_with("--status-fd=") || a.starts_with("--keyid-format="))
}

fn quiet(program: &str) -> Command {
    let mut c = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    c.env_remove("GIT_CONFIG_PARAMETERS");
    c
}

/// 用户自己配置的程序；去掉命令行上的覆盖后再读，否则读到的是应用自身。
fn user_program() -> String {
    let o = quiet("git").args(["config", "--type=path", "--get-regexp", r"^gpg\.(openpgp\.)?program$"]).output();
    let text = o.map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
    text.lines().last().and_then(|l| l.split_once(' ')).map(|(_, v)| v.to_string()).unwrap_or_else(|| "gpg".into())
}

struct Run {
    status: ExitStatus,
    out: Vec<u8>,
    err: Vec<u8>,
}

fn run(program: &str, extra: &[&str], args: &[String], input: Vec<u8>) -> std::io::Result<Run> {
    let mut child = quiet(program).args(extra).args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
    let mut stdin = child.stdin.take().unwrap();
    let writer = std::thread::spawn(move || {
        let _ = stdin.write_all(&input);
    });
    let o = child.wait_with_output()?;
    let _ = writer.join();
    Ok(Run { status: o.status, out: o.stdout, err: o.stderr })
}

/// gpg 状态行 `[GNUPG:] FAILURE sign <错误码>`：高位为来源，低 16 位为原因。
fn failure(err: &[u8]) -> Option<(u32, u32)> {
    let text = String::from_utf8_lossy(err);
    let code: u32 = text.lines().find_map(|l| l.strip_prefix("[GNUPG:] FAILURE sign "))?.trim().parse().ok()?;
    Some((code >> 24, code & 0xffff))
}

/// 没有可用的 pinentry，或它已启动但打不开终端、显示器；用户在 pinentry 中取消或超时不算。
fn cannot_ask(err: &[u8]) -> bool {
    const PINENTRY: u32 = 5;
    const NO_PINENTRY: u32 = 85;
    /// 超时、取消、全部取消。
    const GAVE_UP: [u32; 3] = [62, 99, 198];
    failure(err).is_some_and(|(source, why)| why == NO_PINENTRY || source == PINENTRY && !GAVE_UP.contains(&why))
}

fn bad_passphrase(err: &[u8]) -> bool {
    failure(err).is_some_and(|(_, why)| why == 11)
}

/// 代替 gpg 运行，返回退出码。ask 向应用索取口令，取消时为 None。
pub fn main(args: &[String], ask: impl Fn(&str) -> Option<String>) -> i32 {
    let program = user_program();
    let args = &args[1..];
    let signing = !args.iter().any(|a| a == "--verify");
    let mut data = vec![];
    let _ = std::io::stdin().read_to_end(&mut data);
    let mut done = match run(&program, &[], args, data.clone()) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("error: cannot run {program}: {e}");
            return 127;
        }
    };
    if signing && cannot_ask(&done.err) {
        let key = args.last().map(String::as_str).unwrap_or_default();
        for _ in 0..3 {
            let Some(phrase) = ask(&format!("Enter passphrase for GPG key {key}")) else { break };
            // 口令与待签名内容都走标准输入：gpg 只取第一行作口令，不会出现在命令行里。
            let input = [phrase.as_bytes(), b"\n", &data].concat();
            match run(&program, &["--batch", "--pinentry-mode", "loopback", "--passphrase-fd", "0"], args, input) {
                Ok(r) => done = r,
                Err(_) => break,
            }
            if !bad_passphrase(&done.err) {
                break;
            }
        }
    }
    let _ = std::io::stdout().write_all(&done.out);
    let _ = std::io::stdout().flush();
    let _ = std::io::stderr().write_all(&done.err);
    done.status.code().unwrap_or(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 错误码取自 gpg 2.5 的真实输出。
    #[test]
    fn failures() {
        let f = |n: u32| format!("[GNUPG:] BEGIN_SIGNING H10\n[GNUPG:] FAILURE sign {n}\n").into_bytes();
        assert!(cannot_ask(&f(67108949)), "没有 pinentry");
        assert!(cannot_ask(&f(83918950)), "没有终端");
        assert!(!cannot_ask(&f(83886179)), "用户取消");
        assert!(!cannot_ask(&f(67108875)) && bad_passphrase(&f(67108875)), "口令错误");
        assert!(!cannot_ask(b"gpg: signing failed: No secret key\n"));
    }
}
