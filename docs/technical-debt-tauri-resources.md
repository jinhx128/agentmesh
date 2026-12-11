# Tauri 2.x 资源复制遗漏部分包的问题

## 现象
使用 Tauri 2.x 的 `bundle.resources` 配置复制 `runtime-node_modules` 时，部分包被遗漏。

**配置**：
```json
"../../../dist-node/apps/studio-desktop/runtime-node_modules": "dist-node/node_modules"
```

**源目录**：137 个包
**构建产物**：128 个包

## 缺失的包（9个）
- `@modelcontextprotocol`
- `@types`
- `node-pty`
- `sax`
- `sharp`
- `smol-toml`
- `unpdf`
- `yauzl`
- `zod`

## 临时解决方案
构建完成后手动复制完整 node_modules：
```bash
rm -rf target/release/bundle/macos/AgentMesh.app/Contents/Resources/dist-node/node_modules
cp -R dist-node/apps/studio-desktop/runtime-node_modules \
      target/release/bundle/macos/AgentMesh.app/Contents/Resources/dist-node/node_modules
```

## 待调查
1. Tauri 是否对包名或目录结构有过滤规则
2. 是否与包大小、文件数量或符号链接相关
3. 查阅 Tauri 2.x 文档和 issue tracker

## 长期方案（已实施）

创建了自动化修复脚本：
1. `apps/studio-desktop/src-tauri/fix-bundle-resources.sh` - 在构建后自动补全遗漏的包
2. `scripts/build-desktop.sh` - 包装 `cargo tauri build` 并自动执行修复

**使用方法**：
```bash
# 替代直接运行 cargo tauri build
./scripts/build-desktop.sh
```

**工作原理**：
- Tauri 构建完成后，检测 bundle 输出目录
- 删除不完整的 node_modules
- 从 runtime-node_modules 完整复制所有 137 个包
- 验证修复后的包数量
