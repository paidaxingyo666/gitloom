<div align="center">
  <img src="docs/images/logo.png" width="112" alt="GitLoom">
  <h1>GitLoom</h1>
  <p>お気に入りの IntelliJ IDEA の Git ツールを、IntelliJ IDEA を開かずに。</p>
  <p><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <b>日本語</b> · <a href="README.ko.md">한국어</a></p>
</div>

**IntelliJ IDEA の Git は好き。でも、そのためだけにメモリを大量に使う IDE を起動するのは気が進まない。そんなことはありませんか？**

コードの多くを AI が書く時代になっても、人が見るべきことは残ります。何が変わったのか、何を取り込むのか、そしてどの行を、誰が、いつ、なぜ変更したのか。

そのために IDE を丸ごと開く必要はありません。必要なのは、あの Git ウィンドウだけです。

**そこで GitLoom です。** コミットグラフ、行単位の blame、左右に並べた差分、3 方向マージ、変更リスト、対話的リベース。使い慣れた機能を、軽量な単体アプリにまとめました。コードは AI に任せて、履歴は自分の手に。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/main-en-dark.png">
  <img src="docs/images/main-en-light.png" alt="GitLoom のメインウィンドウ：変更一覧、行ごとの注釈、コミットグラフ">
</picture>

## 機能

- **履歴の監査**: ブランチ、作者、日付、パス、テキストで絞り込めるコミットグラフ。ファイル、ディレクトリ、選択範囲の履歴。Git Blame による注釈。任意のリビジョン時点のリポジトリの閲覧
- **変更のレビュー**: 左右並列と統合の 2 種類の差分表示、単語単位のハイライト。ブランチ、リビジョン、ローカルファイルの比較
- **きめ細かなコミット**: 変更リストまたはステージングエリア。選んだブロックや行だけのコミット。amend、fixup、squash。コミット前チェック。GPG 署名
- **履歴の書き換え**: 対話的リベース、メッセージの変更、squash、drop、cherry-pick、revert、reset、コミットの取り消し
- **コンフリクトの解決**: 競合しない変更を自動で適用できる 3 方向マージ
- **ブランチとリモート**: お気に入り、比較、整理に対応したブランチメニュー。worktree とタグ。fetch、pull、push、複数リポジトリの一括更新
- **作業の一時退避**: シェルフ、stash、パッチの書き出しと取り込み
- **なじみのある操作感**: レイアウト、アイコン、用語は IDEA を踏襲。ライトとダークのテーマ。画面の表示言語は英語と簡体字中国語

## ダウンロード

どちらも[最新リリース](https://github.com/paidaxingyo666/gitloom/releases/latest)から入手できます。

| プラットフォーム | ファイル | 補足 |
| --- | --- | --- |
| macOS 12 以降（Apple シリコン、Intel 両対応） | `GitLoom_0.1.0_universal.dmg` | 署名済みで、Apple の公証を受けています。開いて GitLoom を「アプリケーション」にドラッグしてください。 |
| Windows（x64） | `GitLoom_0.1.0_x64-setup.exe` | コード署名はまだありません。SmartScreen の警告が出たら **詳細情報 → 実行** を選んでください。アップグレードの前に GitLoom を終了してください。 |

GitLoom はお使いのコンピューターにインストール済みの Git を使います。**Git 2.19 以降**が必要です。

## ソースからのビルド

Node.js（20.19+ / 22.12+）、Rust 1.93 以降、お使いの OS に応じた [Tauri の前提環境](https://tauri.app/start/prerequisites/)が必要です。

```bash
npm install

# 開発モードで実行
npm run app:dev

# macOS ユニバーサル版（Apple 向け Rust ターゲットが 2 つ必要）
npm run app:mac

# Windows 版（cargo-xwin を使用）
npm run app:win

# テスト
npm test
cargo test -p gitcore
```

Tauri 2、Rust、React、TypeScript で作られています。

## 現在の状況

初期リリース（0.1.0）です。Windows 版の動作確認は ARM 版 Windows 11 のみで、Intel や AMD の PC ではまだ確認していません。不具合は [Issues](https://github.com/paidaxingyo666/gitloom/issues) でお知らせください。

## ライセンス

[Apache License 2.0](LICENSE)。GitLoom には IntelliJ IDEA Community Edition に由来するコードとアイコンが含まれます。詳しくは [NOTICE](NOTICE) をご覧ください。独立したプロジェクトであり、JetBrains との提携や同社による承認はありません。IntelliJ IDEA は JetBrains s.r.o. の商標です。
