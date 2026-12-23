//! 提交日志：数据加载、过滤、提交图与详情。全部为只读操作。
mod data;
mod details;
mod filter;
mod graph;
mod paths;
mod refs;
mod store;
mod view;

use crate::engine::Engine;
use crate::error::{Result, RpcResult};
use crate::rpc::{self, args, ok};
use crate::types::Person;
use data::ProjectLog;
use details::CommitRef;
use filter::LogFilter;
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use view::{Compare, LogOptions, View, Views};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Element {
    view_id: String,
    version: u64,
    row: u32,
    #[serde(default)]
    element_id: Option<usize>,
}

pub async fn dispatch(eng: &Arc<Engine>, cmd: &str, a: Value) -> RpcResult {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ViewId {
        view_id: String,
    }
    let view = |id: &str| -> Result<Arc<View>> { eng.state.get::<Views>().get(id) };
    match cmd {
        "log.open" => {
            #[derive(Deserialize)]
            struct A {
                project: String,
                filter: LogFilter,
                options: LogOptions,
            }
            let a: A = args(a)?;
            ok(View::open(eng, &eng.project(&a.project)?, a.filter, a.options).await?)
        }
        "log.close" => {
            let a: ViewId = args(a)?;
            eng.state.get::<Views>().close(&a.view_id);
            ok(())
        }
        "log.setFilter" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                view_id: String,
                filter: LogFilter,
            }
            let a: A = args(a)?;
            ok(view(&a.view_id)?.set_filter(eng, a.filter).await?)
        }
        "log.setOptions" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                view_id: String,
                options: LogOptions,
            }
            let a: A = args(a)?;
            ok(view(&a.view_id)?.set_options(eng, a.options).await?)
        }
        "log.refresh" => {
            let a: ViewId = args(a)?;
            ok(view(&a.view_id)?.refresh(eng).await?)
        }
        "log.rows" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                view_id: String,
                version: u64,
                from: usize,
                count: usize,
            }
            let a: A = args(a)?;
            ok(view(&a.view_id)?.rows(a.version, a.from, a.count)?)
        }
        "log.graphClick" => {
            let a: Element = args(a)?;
            let v = view(&a.view_id)?;
            let (info, jump) = v.click(a.version, a.row, a.element_id.unwrap_or(usize::MAX))?;
            ok(json!({"view": info, "jumpTo": jump}))
        }
        "log.graphHover" => {
            let a: Element = args(a)?;
            ok(view(&a.view_id)?.hover(a.version, a.row, a.element_id)?)
        }
        "log.collapseAll" | "log.expandAll" => {
            let a: ViewId = args(a)?;
            ok(view(&a.view_id)?.fold_all(cmd == "log.collapseAll").await?)
        }
        "log.locate" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                view_id: String,
                query: String,
                root: Option<PathBuf>,
            }
            let a: A = args(a)?;
            ok(view(&a.view_id)?.locate(eng, &a.query, a.root.as_deref()).await?)
        }
        "log.adjacent" => {
            #[derive(Deserialize, PartialEq)]
            #[serde(rename_all = "camelCase")]
            enum Direction {
                Parent,
                Child,
            }
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                view_id: String,
                version: u64,
                row: u32,
                direction: Direction,
            }
            let a: A = args(a)?;
            ok(view(&a.view_id)?.adjacent(a.version, a.row, a.direction == Direction::Parent)?)
        }
        "log.details" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                commits: Vec<CommitRef>,
                #[serde(default)]
                with_signature: bool,
            }
            let a: A = args(a)?;
            ok(details::details(eng, a.commits, a.with_signature).await?)
        }
        "log.files" => {
            #[derive(Deserialize)]
            struct A {
                commits: Vec<CommitRef>,
            }
            let a: A = args(a)?;
            ok(details::files(eng, a.commits).await?)
        }
        "log.containingBranches" => {
            let a: CommitRef = args(a)?;
            ok(details::containing(eng, &a.root, &a.hash).await?)
        }
        "log.users" => {
            #[derive(Deserialize)]
            struct A {
                project: String,
            }
            let a: A = args(a)?;
            ok(users(eng, &a.project).await?)
        }
        "log.completePath" => {
            #[derive(Deserialize)]
            struct A {
                project: String,
                query: String,
                limit: usize,
            }
            let a: A = args(a)?;
            let p = eng.project(&a.project)?;
            let log = p.state.get::<ProjectLog>();
            ok(paths::complete(eng, &p, &log.paths, &a.query, a.limit).await?)
        }
        "log.setCherryPickHighlight" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                view_id: String,
                compare: Option<Compare>,
            }
            let a: A = args(a)?;
            ok(view(&a.view_id)?.set_compare(eng, a.compare).await?)
        }
        _ => rpc::unknown(cmd),
    }
}

/// 历史中出现过的作者，按名字排序；尚未加载日志时先加载。
async fn users(eng: &Arc<Engine>, project: &str) -> Result<Vec<Person>> {
    let p = eng.project(project)?;
    let log = p.state.get::<ProjectLog>();
    let pack = match log.current() {
        Some(x) => x,
        None => log.refresh(eng, &p, false).await?,
    };
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<Person> = vec![];
    for r in &pack.roots {
        let mut authors = vec![false; r.store.users.len()];
        r.store.author.iter().for_each(|a| authors[*a as usize] = true);
        for (u, _) in r.store.users.iter().zip(authors).filter(|x| x.1) {
            if seen.insert((u.name.clone(), u.email.to_lowercase())) {
                out.push(u.clone());
            }
        }
    }
    out.sort_by(|a, b| refs::natural_cmp(&a.name, &b.name).then_with(|| a.email.cmp(&b.email)));
    Ok(out)
}
