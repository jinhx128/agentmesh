import React from "react";
import { createRoot } from "react-dom/client";
import "@mantine/core/styles.layer.css";
import { Notifications } from "@mantine/notifications";
import "@mantine/notifications/styles.layer.css";
import { WorkspaceClient as App } from "./features/workspaces/WorkspaceClient";
import { RuntimeMismatchNotice } from "./features/desktop/RuntimeMismatchNotice";
import { StudioThemeProvider } from "./app/StudioThemeProvider";
import "./styles.css";
import "./features/workspaces/workspace-client.css";
import "./features/rooms/rooms.css";
import "./features/rooms/chat-timeline.css";

const rootElement = document.getElementById("root");

if (!rootElement) {
  throw new Error("AgentMesh root element was not found");
}

createRoot(rootElement).render(
  <React.StrictMode>
    <StudioThemeProvider>
      <Notifications position="top-right" limit={4} />
      <App />
      <RuntimeMismatchNotice />
    </StudioThemeProvider>
  </React.StrictMode>,
);
