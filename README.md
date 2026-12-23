<div align="center">
  <img src="docs/images/logo.png" width="112" alt="GitLoom">
  <h1>GitLoom</h1>
  <p>The Git tools you love from IntelliJ IDEA — without opening IntelliJ IDEA.</p>
  <p><b>English</b> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a></p>
</div>

**Love Git in IntelliJ IDEA, but not the idea of launching a memory-hungry IDE just to use it?**

These days AI writes much of the code. What's left for you is the part that matters: seeing what changed, deciding what goes in, and knowing exactly who changed which line, when and why.

You don't need a whole IDE for that. You need its Git window.

**That's GitLoom.** The commit graph, line-by-line blame, side-by-side diffs, three-way merge, changelists and interactive rebase you already know, in a small standalone app. Let AI write the code. Keep the history in your own hands.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/main-en-dark.png">
  <img src="docs/images/main-en-light.png" alt="GitLoom main window: changes, blame annotations and the commit graph">
</picture>

## Features

- **Audit history**: commit graph with filters by branch, author, date, path and text; file, directory and selection history; Annotate with Git Blame; browse the repository at any revision
- **Review changes**: side-by-side and unified diffs with word-level highlighting; compare branches, revisions and local files
- **Commit precisely**: changelists or the staging area; commit selected chunks and lines; amend, fixup and squash; pre-commit checks; GPG signing
- **Rewrite history**: interactive rebase, reword, squash, drop, cherry-pick, revert, reset and undo commit
- **Resolve conflicts**: three-way merge that can apply non-conflicting changes for you
- **Branches and remotes**: branch popup with favorites, compare, cleanup, worktrees, tags; fetch, pull, push and Update Project across several repositories
- **Set work aside**: shelf, stash, and patch export and import
- **Feels familiar**: layout, icons and terms follow IDEA; light and dark themes; English and Simplified Chinese interface

## Download

Get both from the [latest release](https://github.com/paidaxingyo666/gitloom/releases/latest).

| Platform | File | Notes |
| --- | --- | --- |
| macOS 12 or later, Apple silicon and Intel | `GitLoom_0.1.0_universal.dmg` | Signed and notarized by Apple. Open it and drag GitLoom to Applications. |
| Windows, x64 | `GitLoom_0.1.0_x64-setup.exe` | Not code-signed yet, so SmartScreen may warn you: choose **More info → Run anyway**. Close GitLoom before upgrading. |

GitLoom uses the Git installed on your computer. **Git 2.19 or later** is required.

## Build from source

You need Node.js (20.19+ / 22.12+), Rust 1.93 or later, and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your system.

```bash
npm install

# Run in development
npm run app:dev

# macOS universal package (needs both Apple Rust targets)
npm run app:mac

# Windows package (uses cargo-xwin)
npm run app:win

# Tests
npm test
cargo test -p gitcore
```

Built with Tauri 2, Rust, React and TypeScript.

## Status

This is an early release (0.1.0). Windows has been tested on Windows 11 on ARM only, not yet on an Intel or AMD PC. Bug reports are welcome in [Issues](https://github.com/paidaxingyo666/gitloom/issues).

## License

[Apache License 2.0](LICENSE). GitLoom includes code and icons derived from IntelliJ IDEA Community Edition; see [NOTICE](NOTICE). It is an independent project, not affiliated with or endorsed by JetBrains. IntelliJ IDEA is a trademark of JetBrains s.r.o.
