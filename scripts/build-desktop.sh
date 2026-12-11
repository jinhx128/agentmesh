#!/bin/bash
# Build AgentMesh desktop app with Tauri and apply resource fixes

set -e

cd "$(dirname "$0")"
PROJECT_ROOT="$(pwd)"

echo "===== Building Tauri app ====="
cd apps/studio-desktop/src-tauri
cargo tauri build --bundles app

echo ""
echo "===== Applying resource fixes ====="
"$PROJECT_ROOT/apps/studio-desktop/src-tauri/fix-bundle-resources.sh"

echo ""
echo "✓ Build complete: apps/studio-desktop/src-tauri/target/release/bundle/macos/AgentMesh.app"
