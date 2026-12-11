#!/bin/bash
# Workaround for Tauri 2.x resource copying bug that skips some packages
# See: /tmp/tauri-resource-copy-bug.md

set -e

PROJECT_ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
SOURCE_NODE_MODULES="$PROJECT_ROOT/dist-node/apps/studio-desktop/runtime-node_modules"

# Find the bundle output directory
if [ -d "$PROJECT_ROOT/apps/studio-desktop/src-tauri/target/release/bundle/macos/AgentMesh.app" ]; then
  TARGET_NODE_MODULES="$PROJECT_ROOT/apps/studio-desktop/src-tauri/target/release/bundle/macos/AgentMesh.app/Contents/Resources/dist-node/node_modules"

  if [ -d "$TARGET_NODE_MODULES" ]; then
    echo "[fix-bundle-resources] Copying complete node_modules to fix Tauri resource bug..."
    rm -rf "$TARGET_NODE_MODULES"
    cp -R "$SOURCE_NODE_MODULES" "$TARGET_NODE_MODULES"
    echo "[fix-bundle-resources] ✓ Copied $(ls "$TARGET_NODE_MODULES" | wc -l | tr -d ' ') packages"
  else
    echo "[fix-bundle-resources] ⚠️  Bundle node_modules not found, skipping fix"
  fi
else
  echo "[fix-bundle-resources] ⚠️  Bundle not found, skipping fix (may be called before bundling)"
fi
