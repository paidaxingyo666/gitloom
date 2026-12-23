<div align="center">
  <img src="docs/images/logo.png" width="112" alt="GitLoom">
  <h1>GitLoom</h1>
  <p>你喜欢的 IntelliJ IDEA Git 工具，不用再为它打开 IntelliJ IDEA。</p>
  <p><a href="README.md">English</a> · <b>简体中文</b> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a></p>
</div>

**喜欢 IntelliJ IDEA 里的 Git，却不想只为了它，就请出那个吃内存的大家伙？**

如今代码可以交给 AI 写，但有些事还得你来把关：改了什么、哪些该进仓库，以及哪一行是谁、在什么时候、为什么改的。

做这些不需要一整个 IDE，只需要它的那个 Git 窗口。

**那就来用 GitLoom 吧。** 提交图、逐行追溯、并排对比、三方合并、变更列表、交互式变基，都是你熟悉的样子，装进一个轻巧的独立应用里。代码让 AI 去写，历史由你说了算。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/main-zh-dark.png">
  <img src="docs/images/main-zh-light.png" alt="GitLoom 主窗口：更改列表、逐行注解与提交图">
</picture>

## 功能

- **审计历史**：提交图，可按分支、作者、日期、路径和文本过滤；文件、目录和选中内容的历史；Git Blame 逐行注解；浏览任意修订时的整个仓库
- **审查更改**：并排与统一两种差异视图，高亮到单词；比较分支、修订和本地文件
- **精确提交**：变更列表或暂存区任选；可只提交选中的代码块和行；修正、fixup、压缩；提交前检查；GPG 签名
- **改写历史**：交互式变基、改写消息、压缩、删除提交、拣选、还原、重置、撤销提交
- **解决冲突**：三方合并，可自动应用无冲突的更改
- **分支与远程**：分支弹窗，支持收藏、比较、清理；工作树与标签；获取、拉取、推送，以及跨多个仓库的“更新项目”
- **暂放工作**：搁置（Shelf）、贮藏（Stash）、补丁导出与导入
- **熟悉的手感**：布局、图标和术语沿用 IDEA；浅色与深色主题；简体中文与英文界面

## 下载

两个安装包都在[最新版本](https://github.com/paidaxingyo666/gitloom/releases/latest)页面。

| 平台 | 文件 | 说明 |
| --- | --- | --- |
| macOS 12 及以上，Apple 芯片与 Intel 通用 | `GitLoom_0.1.0_universal.dmg` | 已签名并通过 Apple 公证。打开后把 GitLoom 拖进“应用程序”。 |
| Windows，x64 | `GitLoom_0.1.0_x64-setup.exe` | 暂无代码签名，SmartScreen 可能会提示风险：点 **更多信息 → 仍要运行**。升级前请先关闭 GitLoom。 |

GitLoom 调用你电脑上已安装的 Git，需要 **Git 2.19 或更高版本**。

## 从源码构建

需要 Node.js（20.19+ / 22.12+）、Rust 1.93 或更高版本，以及所在系统的 [Tauri 依赖](https://tauri.app/start/prerequisites/)。

```bash
npm install

# 开发模式运行
npm run app:dev

# macOS 通用安装包（需要两个 Apple Rust target）
npm run app:mac

# Windows 安装包（使用 cargo-xwin）
npm run app:win

# 测试
npm test
cargo test -p gitcore
```

使用 Tauri 2、Rust、React 和 TypeScript 构建。

## 当前状态

这是早期版本（0.1.0）。Windows 版目前只在 ARM 版 Windows 11 上测试过，还没有在 Intel 或 AMD 电脑上测试。遇到问题欢迎提 [Issue](https://github.com/paidaxingyo666/gitloom/issues)。

## 许可证

[Apache License 2.0](LICENSE)。GitLoom 包含源自 IntelliJ IDEA 社区版的代码和图标，详见 [NOTICE](NOTICE)。本项目独立开发，与 JetBrains 无关联，也未获其认可。IntelliJ IDEA 是 JetBrains s.r.o. 的商标。
