<div align="center">
  <img src="docs/images/logo.png" width="112" alt="GitLoom">
  <h1>GitLoom</h1>
  <p>你喜歡的 IntelliJ IDEA Git 工具，不必再為它打開 IntelliJ IDEA。</p>
  <p><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <b>繁體中文</b> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a></p>
</div>

**喜歡 IntelliJ IDEA 裡的 Git，卻不想只為了它，就請出那個吃記憶體的大傢伙？**

如今程式碼可以交給 AI 寫，但有些事還是得由你把關：改了什麼、哪些該進儲存庫，以及哪一行是誰、在什麼時候、為什麼改的。

做這些不需要一整個 IDE，只需要它的那個 Git 視窗。

**那就來用 GitLoom 吧。** 提交圖、逐行追溯、並排比對、三方合併、變更清單、互動式 rebase，都是你熟悉的樣子，裝進一個輕巧的獨立應用程式裡。程式碼讓 AI 去寫，歷史由你說了算。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/main-zh-dark.png">
  <img src="docs/images/main-zh-light.png" alt="GitLoom 主視窗：變更清單、逐行註解與提交圖">
</picture>

## 功能

- **稽核歷史**：提交圖，可依分支、作者、日期、路徑和文字篩選；檔案、目錄和選取內容的歷史；Git Blame 逐行註解；瀏覽任一修訂版本的整個儲存庫
- **審查變更**：並排與統一兩種差異檢視，標示到單字；比較分支、修訂版本和本機檔案
- **精確提交**：變更清單或暫存區任選；可只提交選取的區塊和行；amend、fixup、squash；提交前檢查；GPG 簽章
- **改寫歷史**：互動式 rebase、修改訊息、squash、刪除提交、cherry-pick、revert、reset、復原提交
- **解決衝突**：三方合併，可自動套用無衝突的變更
- **分支與遠端**：分支選單，支援收藏、比較、清理；worktree 與標籤；fetch、pull、push，以及跨多個儲存庫的「更新專案」
- **暫放工作**：擱置（Shelf）、Stash、修補檔匯出與匯入
- **熟悉的手感**：版面、圖示和用語沿用 IDEA；淺色與深色主題；介面語言為簡體中文與英文

## 下載

兩個安裝檔都在[最新版本](https://github.com/paidaxingyo666/gitloom/releases/latest)頁面。

| 平台 | 檔案 | 說明 |
| --- | --- | --- |
| macOS 12 以上，Apple 晶片與 Intel 通用 | `GitLoom_0.1.0_universal.dmg` | 已簽章並通過 Apple 公證。打開後把 GitLoom 拖進「應用程式」。 |
| Windows，x64 | `GitLoom_0.1.0_x64-setup.exe` | 尚無程式碼簽章，SmartScreen 可能會提示風險：點 **其他資訊 → 仍要執行**。升級前請先關閉 GitLoom。 |

GitLoom 使用你電腦上已安裝的 Git，需要 **Git 2.19 或更新版本**。

## 從原始碼建置

需要 Node.js（20.19+ / 22.12+）、Rust 1.93 或更新版本，以及所在系統的 [Tauri 相依套件](https://tauri.app/start/prerequisites/)。

```bash
npm install

# 開發模式執行
npm run app:dev

# macOS 通用安裝檔（需要兩個 Apple Rust target）
npm run app:mac

# Windows 安裝檔（使用 cargo-xwin）
npm run app:win

# 測試
npm test
cargo test -p gitcore
```

以 Tauri 2、Rust、React 和 TypeScript 建置。

## 目前狀態

這是早期版本（0.1.0）。Windows 版目前只在 ARM 版 Windows 11 上測試過，尚未在 Intel 或 AMD 電腦上測試。遇到問題歡迎提 [Issue](https://github.com/paidaxingyo666/gitloom/issues)。

## 授權條款

[Apache License 2.0](LICENSE)。GitLoom 包含源自 IntelliJ IDEA 社群版的程式碼和圖示，詳見 [NOTICE](NOTICE)。本專案獨立開發，與 JetBrains 無關聯，也未獲其認可。IntelliJ IDEA 是 JetBrains s.r.o. 的商標。
