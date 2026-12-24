import { fileURLToPath } from "node:url";
import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const studioRoot = fileURLToPath(new URL(".", import.meta.url));
const frontendRoot = fileURLToPath(new URL("./src/", import.meta.url));
const builtAssetDir = path.resolve(studioRoot, "..", "..", "dist-node", "apps", "studio-web", "frontend");
const workspaceFileModules = new Set([
  "WorkspaceActivityRecords.tsx", "WorkspaceFilePreview.tsx", "WorkspaceFilesPanel.tsx",
  "AttachmentPreview.tsx", "AttachmentThumbnail.tsx", "ImageZoom.tsx", "RecordModeTabs.tsx",
]);
const workspaceMemberModules = new Set([
  "NewConversation.tsx", "InviteMember.tsx", "MemberActions.tsx", "MemberSourcePicker.tsx",
  "MemberSelect.tsx", "ComposerRecipientPicker.tsx", "WorkspaceSettingsView.tsx",
  "SessionPermissions.tsx", "CoordinatorAutoParticipationSwitch.tsx", "ConversationInfoDialog.tsx",
  "ConversationInfoFiles.tsx", "RemoveWorkspaceDialog.tsx", "WorkspaceNavigation.tsx",
]);

export default defineConfig({
  root: frontendRoot,
  plugins: [react()],
  build: {
    outDir: builtAssetDir,
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/@mantine/")) {
            return "mantine";
          }
          if (id.includes("node_modules/highlight.js/")) {
            return "highlight";
          }
          if (id.includes("node_modules/")) {
            return "vendor";
          }
          const source = id.replaceAll("\\", "/");
          if (source.includes("/packages/core/")) {
            return "core-contracts";
          }
          if (source.includes("/apps/studio-web/src/features/workspaces/")) {
            const name = path.basename(source);
            if (name === "WorkspaceClient.tsx") return "workspace-shell";
            if (workspaceFileModules.has(name)) return "workspace-files";
            if (workspaceMemberModules.has(name)) return "workspace-members";
            return "workspace-chat";
          }
          if (source.includes("/apps/studio-web/src/features/agents/")) return "agents";
          if (source.includes("/apps/studio-web/src/features/catalog/")) return "catalog";
          if (source.includes("/apps/studio-web/src/features/settings/")) return "settings";
          return undefined;
        },
      },
    },
  },
  resolve: {
    alias: {
      "@studio": frontendRoot,
    },
  },
  server: {
    fs: {
      allow: [studioRoot],
    },
  },
});
