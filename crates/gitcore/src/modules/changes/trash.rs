//! 移到系统废纸篓 / 回收站。失败时返回错误，绝不退化为永久删除。
use crate::error::{Result, RpcError};
use parking_lot::RwLock;
use std::path::PathBuf;

/// 测试时改为移动到指定目录，避免污染真实废纸篓。
#[derive(Default)]
pub struct TrashOverride(pub RwLock<Option<PathBuf>>);

pub async fn trash(over: &TrashOverride, files: &[PathBuf]) -> Result<()> {
    let dir = over.0.read().clone();
    if let Some(dir) = dir {
        std::fs::create_dir_all(&dir)?;
        for f in files {
            let name = f.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            std::fs::rename(f, dir.join(format!("{}-{name}", crate::util::random_id())))?;
        }
        return Ok(());
    }
    // Windows 上路径经 stdin 传入，没有长度限制，而每启动一次 PowerShell 约需一秒。
    if cfg!(windows) {
        return system_trash(files).await;
    }
    for b in crate::util::batches(files, |f| f.as_os_str().len()) {
        system_trash(b).await?;
    }
    Ok(())
}

async fn finish(mut c: tokio::process::Command, stdin: Vec<u8>) -> Result<()> {
    use tokio::io::AsyncWriteExt;
    let fail = |m: String| RpcError::new("trashFailed", m);
    crate::platform::hide_console(&mut c);
    c.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
    let mut child = c.spawn().map_err(|e| fail(e.to_string()))?;
    if let Some(mut w) = child.stdin.take() {
        let _ = w.write_all(&stdin).await;
        let _ = w.shutdown().await;
    }
    let o = child.wait_with_output().await?;
    if o.status.success() {
        return Ok(());
    }
    Err(fail(String::from_utf8_lossy(&o.stderr).trim().to_string()))
}

/// 通过 NSFileManager 移动，不需要“自动化控制 Finder”的授权。
#[cfg(target_os = "macos")]
async fn system_trash(files: &[PathBuf]) -> Result<()> {
    const JS: &str = r#"ObjC.import('Foundation');
function run(argv) {
  const failed = [];
  for (const p of argv) {
    const err = Ref();
    if (!$.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError($.NSURL.fileURLWithPath(p), null, err))
      failed.push(p + ': ' + ObjC.unwrap(err[0].localizedDescription));
  }
  if (failed.length) throw new Error(failed.join('\n'));
}"#;
    let mut c = tokio::process::Command::new("/usr/bin/osascript");
    c.args(["-l", "JavaScript", "-e", JS]).args(files);
    finish(c, vec![]).await
}

/// 网络盘、U 盘没有回收站，系统会直接永久删除，因此先检查驱动器类型。
#[cfg(windows)]
async fn system_trash(files: &[PathBuf]) -> Result<()> {
    const PS: &str = r#"$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.Encoding]::UTF8
Add-Type -AssemblyName Microsoft.VisualBasic
$failed=@()
while($null -ne ($l=[Console]::In.ReadLine())){
  if($l -eq ''){continue}
  $p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($l))
  try{
    $d=New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($p))
    if($d.DriveType -ne 'Fixed'){throw 'Recycle Bin is not available on this drive'}
    if([IO.Directory]::Exists($p)){[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p,'OnlyErrorDialogs','SendToRecycleBin')}
    else{[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p,'OnlyErrorDialogs','SendToRecycleBin')}
  }catch{$failed+=($p+': '+$_.Exception.Message)}
}
if($failed.Count){[Console]::Error.WriteLine($failed -join "`n");exit 1}"#;
    let mut c = tokio::process::Command::new("powershell.exe");
    c.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", PS]);
    // 路径用 base64 逐行传入，避开控制台代码页与引号转义问题。
    let input: String = files.iter().map(|f| crate::util::base64(f.to_string_lossy().as_bytes()) + "\n").collect();
    finish(c, input.into_bytes()).await
}

#[cfg(not(any(target_os = "macos", windows)))]
async fn system_trash(files: &[PathBuf]) -> Result<()> {
    let mut c = tokio::process::Command::new("gio");
    c.arg("trash").arg("--").args(files);
    finish(c, vec![]).await
}
