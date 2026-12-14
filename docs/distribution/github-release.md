# AgentMesh GitHub Release Checklist

`schema_version`: 1

本文件定义 GitHub Releases 页面可见的发布流程。只推送 git tag 不算完成发布；
完成发布必须能通过 `gh release view <tag>` 查到非 draft Release，并看到完整资产。

## 发布定义

一次 GitHub Release 必须同时满足：

- `main` 已推送到 `origin/main`。
- 当前版本存在本地 annotated tag，例如 `v0.1.2`。
- 同名 tag 已推送到 `origin`。
- GitHub Release 页面存在同名 Release，且不是 draft / prerelease。
- Release assets 至少包含：
  - `agentmesh-<version>.tgz`
  - `AgentMesh_<version>_aarch64.dmg`
  - `AgentMesh_<version>_aarch64.app.tar.gz`
  - `AgentMesh_<version>_aarch64.app.tar.gz.sig`
  - `latest.json`
  - `agentmesh-skill-<version>.md`
  - `SHA256SUMS`
- `npm run publish:github` 或 `npm run release:github:verify` 通过。

## 前置条件

- `package.json`、workspace package versions、Tauri/Cargo 版本和文档版本已经同步。
- `changelog/` 已记录本次发布。
- `npm test`、`cargo check`、`npm run studio-desktop:package:dev` 和 DMG build 已通过。
- npm 账号要求 2FA 时，`npm publish` 会在构建结束后提示输入当次的 6 位 OTP。
  不要提前取码（会过期），也不要把验证码写进脚本或命令历史。
- 本机已安装并登录 GitHub CLI：`gh auth status`。
- 本机可运行 Rust/Tauri DMG build。
- 创建或补传 Release 时，当前 HEAD 必须正好是 `v<version>` 指向的 commit，
  且工作区必须干净；脚本会强制检查，防止发布后本地继续变更时覆盖同版本资产。

## 标准流程

1. 确认工作区和远端状态：

```sh
git status -sb
git fetch origin main --tags
git status -sb
```

2. 提交版本和日志：

```sh
git add <changed-files>
git diff --cached --check
git commit -m "release: 发布 <version>"
```

3. 创建并推送 tag：

```sh
git tag -a v<version> -m "发布 v<version>"
git push origin main v<version>
```

4. 创建 GitHub Release 并上传资产：

```sh
npm run publish:github -- --notes-file <release-notes.md>
```

如果没有传 `--notes-file`，脚本会生成一份包含资产清单和安装 / 升级边界的临时
release notes。正式发布应优先提供人工整理过的 notes，并至少说明：

- Desktop Studio 必须用同版本 DMG 完整替换 `AgentMesh.app`，不要混用旧 app
  resources、sidecar 或 UI assets。
- DMG 是否签名、是否 notarized、目标架构，以及首次打开 / Gatekeeper 限制。
- PATH-visible CLI 是独立安装渠道，需要用同版本 tarball 重新 `npm install -g`。
- `0.1.10` 到首个 updater-enabled 版本 `0.1.11` 需要手动替换一次 DMG，安装
  `0.1.11` 后的后续版本可在应用内更新。

5. 验证 GitHub Release：

```sh
npm run release:github:verify
```

`npm run publish:github` 会在创建或补传后自动调用 verify。单独验证时必须检查到
Release 不是 draft / prerelease，全部版本化资产和 `latest.json` 都已上传。底层 `npm run
release:github` 在创建或补传资产后会立即比较远端资产 digest 与本地
`dist-release/` 文件；发布后如果工作区继续变化，单独 verify 默认不再比较本地
tarball，避免把新构建产物误判成已发布产物。

`v0.1.11` 是第一个 updater-enabled Release；它的 `latest.json` 必须指向同一 tag 下的
`AgentMesh_0.1.11_aarch64.app.tar.gz`，且 metadata signature 必须与同名 `.sig` 完全一致。
验证脚本还会查询 GitHub `releases/latest` API，要求 latest tag 与当前发布 tag 一致，
避免 stable updater endpoint 指向旧 Release 或 prerelease。

需要强制比较当前本地 `dist-release/` 时：

```sh
npm run release:github:verify -- --compare-local
```

## 资产准备

只准备本地资产、不触碰 GitHub：

```sh
npm run release:assets
```

复用已存在的 `dist-node` 和 DMG：

```sh
npm run release:assets -- --skip-build
```

脚本会生成或刷新：

- `dist-release/agentmesh-<version>.tgz`
- `dist-release/AgentMesh_<version>_aarch64.dmg`
- `dist-release/AgentMesh_<version>_aarch64.app.tar.gz`
- `dist-release/AgentMesh_<version>_aarch64.app.tar.gz.sig`
- `dist-release/latest.json`
- `dist-release/agentmesh-skill-<version>.md`
- `dist-release/SHA256SUMS`

## 打包自包含与冷启动门禁

桌面 App 的 runtime 依赖必须随包发布，不能依赖构建机路径：

- `dist-node/apps/studio-desktop/runtime-node_modules` 里的 pnpm 顶层包是绝对路径
  符号链接时，`sidecar-bundle` 必须解引用复制（`cpSync` 的 `dereference: true`）；
  产物内出现符号链接会让安装后的 runtime 报 `Cannot find package 'zod'`。
- `tauri.conf.json` 的 resources 必须把 `runtime-node_modules` 映射为
  `dist-node/node_modules`。Node 从 `dist-node/packages/core/src` 向上解析模块，
  只会命中这个位置；换成其他目标路径会导致 runtime 启动失败。
- `github-release.mjs` 在上传前会挂载最终 DMG，把 `.app` 复制到仓库外，用隔离的
  `HOME` 和 `AGENTMESH_RUNTIME_DIRECTORY` 启动 runtime，确认能读到 `OWNER.json`
  并响应 `/api/v1/agents/tools`。未通过该检查时不得发布。
  `--skip-cold-start` 只用于事故恢复，使用时必须在记录中注明。

打包后如需手动核对，可挂载 DMG，确认
`Contents/Resources/dist-node/node_modules/zod/package.json` 是普通文件而不是
指向仓库的符号链接，再按上面的方式启动一次。

## 公开 tag 与资产补发边界

- 已推送的公开 tag 不移动。发现产物有问题时，修代码并发补丁版本，而不是强推
  同名 tag；同名 tag 指向多个提交会让已下载的产物无法追溯。
- 补传资产时只补缺失或损坏的文件：同名且摘要一致则跳过；摘要不一致时停止补传，
  记录新旧摘要并发补丁版本。
- 发布事故需要在 Release notes 或 `docs/distribution/` 下记录：受影响版本、
  新旧提交、已知有问题的资产摘要、修复版本与用户升级方式。

## npm 发布

标准发布用 `npm run publish:npm`。脚本默认执行短验证：打包一次，在仓库外的空目录
安装该 tarball，保留 `postinstall`，运行 `agentmesh version --json` 并对比版本。
依赖、安装脚本、CLI 入口或打包文件有变化时，改用 `--full-smoke` 跑完整安装套件。
短验证失败时不得发布。

## 漏发补救

如果 tag 已经推送，但 GitHub Releases 页面看不到新版本，先确认：

```sh
git ls-remote --tags origin v<version>
gh release view v<version> --repo jinhx128/agentmesh
```

当 tag 存在而 `gh release view` 返回 `release not found` 时，执行：

```sh
npm run publish:github -- --notes-file <release-notes.md>
```

脚本发现 Release 已存在时，会使用 `gh release upload --clobber` 覆盖上传同名资产，
然后再次验证，适合补传或修复缺失资产。
覆盖上传仍要求当前 HEAD 等于当前版本 tag，且工作区干净。

## 失败处理

- 缺本地 tag：先创建 annotated tag，不要让脚本隐式创建 tag。
- 缺远端 tag：先 `git push origin v<version>`，再创建 Release。
- 缺 DMG：去掉 `--skip-build`，或先运行 Tauri DMG build。
- HEAD 不等于 tag：切回对应 release commit，或先创建新的版本/tag，不要覆盖旧版本资产。
- 工作区不干净：先提交或 stash。只有恢复半失败发布且确认资产来自同一 commit 时，才使用
  `--allow-dirty`。
- `gh` 未登录：运行 `gh auth login` 或切换到已授权环境。
- 验证失败：不要宣布发布完成；修复缺失资产或 Release 状态后重新运行
  `npm run release:github:verify`。
