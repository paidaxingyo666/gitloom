//! 搁置的存放位置：默认在应用数据目录，可按项目改到自选目录。
use super::store::{Store, META};
use crate::engine::Project;
use crate::error::{Result, RpcError};
use crate::util;
use std::path::{Path, PathBuf};

const CONFIG: &str = "shelf-location";

fn default_dir(p: &Project) -> PathBuf {
    p.data_dir.join("shelf")
}

/// 读不到时必须报错：退回默认位置会让已有的搁置全部“消失”，新的又存到别处。
fn custom(p: &Project) -> Result<Option<PathBuf>> {
    let b = util::read_data(&p.data_dir.join(CONFIG))?;
    Ok(b.map(|b| String::from_utf8_lossy(&b).into_owned()).filter(|s| !s.is_empty()).map(PathBuf::from))
}

/// 自选目录里可能有用户的其他文件，也可能被多个项目共用，因此只使用其中属于本项目的子目录。
fn within(p: &Project, dir: Option<&Path>) -> PathBuf {
    dir.map_or_else(|| default_dir(p), |d| d.join(format!("shelf-{}", p.id)))
}

pub fn current(p: &Project) -> Result<PathBuf> {
    Ok(within(p, custom(p)?.as_deref()))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Location {
    current: PathBuf,
    default_dir: PathBuf,
    custom: Option<PathBuf>,
}

pub fn get(p: &Project) -> Result<Location> {
    Ok(Location { current: current(p)?, default_dir: default_dir(p), custom: custom(p)? })
}

/// 改变位置。`move_existing` 时先全部复制再切换，任何一步失败都维持原样；旧位置最后才删除。
pub fn set(p: &Project, dir: Option<PathBuf>, move_existing: bool) -> Result<()> {
    if dir.as_ref().is_some_and(|d| !d.is_absolute()) {
        return Err(RpcError::invalid("The directory path is not absolute"));
    }
    if dir.as_ref().is_some_and(|d| d.to_str().is_none()) {
        return Err(RpcError::invalid("The directory path is not valid Unicode"));
    }
    let store = Store::of(p)?;
    let _g = store.guard();
    let (from, to) = (current(p)?, within(p, dir.as_deref()));
    if from == to {
        return Ok(());
    }
    // 反方向（从里面搬出来）不会再嵌套，要放行，否则已经嵌套的无法脱身。
    let (real_from, real_to) = (real(&from), real(&to));
    if real_to != real_from && real_to.starts_with(&real_from) {
        return Err(RpcError::invalid("The directory is inside the current shelf directory"));
    }
    std::fs::create_dir_all(&to)?;
    // 只读目录要在切换之前发现，否则之后每次搁置都会失败。
    let name = format!(".probe{}", util::random_id());
    let probe = to.join(&name);
    std::fs::write(&probe, b"")?;
    // 大小写不同或经符号链接的两个路径可能是同一目录，此时“移走”等于删光。
    let same = from.join(&name).exists();
    std::fs::remove_file(&probe)?;
    let ids: Vec<String> = if move_existing && !same { store.ids()? } else { vec![] };
    let mut copied = vec![];
    let done = ids.iter().try_for_each(|id| {
        let mut target = to.join(id);
        if target.join(META).exists() {
            if same_files(&from.join(id), &target) {
                return Ok(());
            }
            // 新位置有同名但内容不同的搁置（以前移动时留下的），两份都保留。
            target = to.join(format!("{id}-{}", &util::random_id()[..4]));
        }
        copied.push(target.clone());
        copy(&from.join(id), &target)
    });
    let done = done.and_then(|_| util::write_atomic(&p.data_dir.join(CONFIG), dir.as_deref().map_or("", |d| d.to_str().unwrap_or("")).as_bytes()));
    if let Err(e) = done {
        copied.iter().for_each(|d| drop(std::fs::remove_dir_all(d)));
        return Err(e);
    }
    ids.iter().for_each(|id| drop(std::fs::remove_dir_all(from.join(id))));
    Ok(())
}

/// 真实路径；末尾尚不存在的部分原样保留。
fn real(p: &Path) -> PathBuf {
    std::fs::canonicalize(p).unwrap_or_else(|_| match (p.parent(), p.file_name()) {
        (Some(d), Some(n)) => real(d).join(n),
        _ => p.to_path_buf(),
    })
}

/// `a` 中的文件在 `b` 中都有相同的一份。
fn same_files(a: &Path, b: &Path) -> bool {
    let Ok(rd) = std::fs::read_dir(a) else { return false };
    rd.into_iter().all(|e| e.is_ok_and(|e| matches!((std::fs::read(e.path()), std::fs::read(b.join(e.file_name()))), (Ok(x), Ok(y)) if x == y)))
}

/// 描述文件最后复制：中断时留下的目录不会被当成完整的搁置。
fn copy(from: &Path, to: &Path) -> Result<()> {
    std::fs::create_dir_all(to)?;
    for e in std::fs::read_dir(from)? {
        let e = e?;
        if e.file_name() != META {
            std::fs::copy(e.path(), to.join(e.file_name()))?;
        }
    }
    std::fs::copy(from.join(META), to.join(META))?;
    Ok(())
}
