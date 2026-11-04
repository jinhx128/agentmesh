# 交互调用的 PTY 后端

## 启用范围

POSIX Run/Call 只有在没有 prompt stdin、没有 stdout 捕获，且 stdin/stdout/stderr
都是继承的真实终端时才启用 node-pty。同步 helper 使用 fd3 判断原始输入，
不会把私有请求管道误当终端。Room、能力探针、结构化输出和非终端输入继续使用
原有管道；Windows 不新增共享许可或 PTY 能力声明。

PTY 输出是合并的终端流，可能包含 ANSI 和 CRLF，不能解释成独立 stdout/stderr。
初始窗口尺寸和后续 resize 转发到子终端。原终端进入 raw mode 后，所有退出路径
都尝试恢复原始模式；同步调用的 helper 异常退出时，存活父进程补做恢复。
正常路径在释放终端许可前完成恢复，父进程不在释放后重复修改终端。

Ctrl-C 和 Ctrl-Z 均结束当前受管调用，并等待进程组退出。Ctrl-Z 不提供 shell
后台挂起/恢复功能，避免挂起写者仍占用目录而用户误以为任务结束。外部发送
SIGSTOP/SIGKILL 无法执行 JavaScript finally；helper死亡时未知许可继续保留，
不能据此声称所有任意故障下都已回收。

## 资源与退出

目录及终端设备身份作为一次原子许可请求。不同工作区争用同一终端也会串行，
避免多个 helper 同时切换 raw mode。只有在获得许可后才接管终端。

PTY provider 必须是独立进程组 leader。运行时绑定真实 PID/PGID，取消使用组级
TERM/KILL，node-pty 的 onExit 只表示 leader 退出，不独立证明整个组消失。
只有组查询确认 ESRCH 才允许释放；EPERM 或未知状态保留保护。此机制管理同组
后代，不是限制主动 setsid/setpgid 逃逸的系统沙箱。

## 安装和 Desktop 分发

node-pty 固定1.1.0，包含原生addon。macOS安装后处理仅修复其spawn-helper执行位；
跳过安装脚本的可写安装还可在首次交互启动时修复。只读且缺执行位的安装明确报错。
其他原生加载/ABI错误会报告调用失败，不静默退回无保护执行。

Desktop打包选择当前目标架构的pty.node和spawn-helper，支持build/Release、
build/Debug及目标prebuild。错误架构、缺文件、当前不支持的FAT/universal文件
拒绝打包；清除其他架构和中间产物，修复打包副本执行位。

macOS签名发布流程必须按以下顺序执行：

1. 完成build和sidecar bundle，从返回的bundledPtyNativeFiles取得两个原生文件。
2. 使用项目正式Developer ID对它们签名，审核原有Node/libnode的完整签名覆盖。
3. 直接运行`node dist-node/apps/studio-desktop/src/distribution-smoke.js --mode signed`。
   它要求原生文件属于`APPLE_TEAM_ID`对应的Developer ID Application；ad-hoc签名不满足。
4. 执行最终app签名、公证和Gatekeeper验证，在最终app中验证实际PTY启动。

`studio-desktop:package:signed`仍会重新bundle，覆盖先前手工签名的副本，因此在
正式签名流水线接入前会明确阻断，不能把环境变量齐备当成已签名。
不要通过删除签名校验或使用dry-run报告来绕过发布门禁。

当前实测平台为macOS arm64。x64原生文件选择有fixture验证，但没有x64主机实测；
Linux addon/终端行为、Developer ID最终app加载和公证仍需对应环境验证。
