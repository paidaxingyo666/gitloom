<div align="center">
  <img src="docs/images/logo.png" width="112" alt="GitLoom">
  <h1>GitLoom</h1>
  <p>좋아하던 IntelliJ IDEA의 Git 도구를, IntelliJ IDEA를 열지 않고.</p>
  <p><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <b>한국어</b></p>
</div>

**IntelliJ IDEA의 Git은 좋은데, 그것 하나 쓰자고 메모리를 잔뜩 먹는 IDE를 켜기는 싫으신가요?**

이제 코드는 AI가 많이 써 줍니다. 그래도 사람이 챙겨야 할 일은 남아 있습니다. 무엇이 바뀌었는지, 무엇을 반영할지, 그리고 어느 줄을 누가, 언제, 왜 바꿨는지 확인하는 일입니다.

그 일에 IDE 전체는 필요 없습니다. 그 Git 창 하나면 됩니다.

**그래서 GitLoom입니다.** 커밋 그래프, 줄 단위 blame, 나란히 보는 diff, 3-way 병합, 변경 목록, 대화형 리베이스까지, 익숙한 기능을 가벼운 독립 앱에 담았습니다. 코드는 AI에게 맡기고, 히스토리는 직접 챙기세요.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/main-en-dark.png">
  <img src="docs/images/main-en-light.png" alt="GitLoom 메인 창: 변경 목록, 줄별 주석, 커밋 그래프">
</picture>

## 기능

- **히스토리 감사**: 브랜치, 작성자, 날짜, 경로, 텍스트로 거를 수 있는 커밋 그래프. 파일, 디렉터리, 선택 영역의 히스토리. Git Blame 주석. 원하는 리비전 시점의 저장소 탐색
- **변경 검토**: 나란히 보기와 통합 보기, 단어 단위 강조. 브랜치, 리비전, 로컬 파일 비교
- **세밀한 커밋**: 변경 목록 또는 스테이징 영역. 선택한 블록과 줄만 커밋. amend, fixup, squash. 커밋 전 검사. GPG 서명
- **히스토리 수정**: 대화형 리베이스, 메시지 수정, squash, drop, cherry-pick, revert, reset, 커밋 취소
- **충돌 해결**: 충돌하지 않는 변경을 자동으로 적용할 수 있는 3-way 병합
- **브랜치와 원격**: 즐겨찾기, 비교, 정리를 지원하는 브랜치 메뉴. worktree와 태그. fetch, pull, push, 여러 저장소를 한 번에 업데이트
- **작업 잠시 치워 두기**: 셸프(Shelf), stash, 패치 내보내기와 가져오기
- **익숙한 사용감**: 레이아웃, 아이콘, 용어는 IDEA를 따릅니다. 라이트 및 다크 테마. 화면 언어는 영어와 중국어 간체

## 다운로드

두 파일 모두 [최신 릴리스](https://github.com/paidaxingyo666/gitloom/releases/latest)에서 받을 수 있습니다.

| 플랫폼 | 파일 | 참고 |
| --- | --- | --- |
| macOS 12 이상(Apple Silicon, Intel 공용) | `GitLoom_0.1.0_universal.dmg` | 서명과 Apple 공증을 마쳤습니다. 열어서 GitLoom을 응용 프로그램 폴더로 끌어다 놓으세요. |
| Windows(x64) | `GitLoom_0.1.0_x64-setup.exe` | 아직 코드 서명이 없어 SmartScreen 경고가 뜰 수 있습니다. **추가 정보 → 실행**을 선택하세요. 업그레이드하기 전에 GitLoom을 종료하세요. |

GitLoom은 컴퓨터에 설치된 Git을 사용합니다. **Git 2.19 이상**이 필요합니다.

## 소스에서 빌드

Node.js(20.19+ / 22.12+), Rust 1.93 이상, 운영체제에 맞는 [Tauri 사전 요구 사항](https://tauri.app/start/prerequisites/)이 필요합니다.

```bash
npm install

# 개발 모드로 실행
npm run app:dev

# macOS 유니버설 패키지(Apple용 Rust 타깃 2개 필요)
npm run app:mac

# Windows 패키지(cargo-xwin 사용)
npm run app:win

# 테스트
npm test
cargo test -p gitcore
```

Tauri 2, Rust, React, TypeScript로 만들었습니다.

## 현재 상태

초기 릴리스(0.1.0)입니다. Windows 버전은 ARM용 Windows 11에서만 테스트했고, Intel이나 AMD PC에서는 아직 테스트하지 않았습니다. 문제가 있으면 [Issues](https://github.com/paidaxingyo666/gitloom/issues)에 알려 주세요.

## 라이선스

[Apache License 2.0](LICENSE). GitLoom에는 IntelliJ IDEA Community Edition에서 가져온 코드와 아이콘이 포함되어 있습니다. 자세한 내용은 [NOTICE](NOTICE)를 참고하세요. 독립적으로 개발한 프로젝트이며 JetBrains와 제휴하거나 승인을 받지 않았습니다. IntelliJ IDEA는 JetBrains s.r.o.의 상표입니다.
