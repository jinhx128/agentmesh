import { checkAgentMeshUpdate } from "@agentmesh/runtime/src/update/check.js";
import { refreshAgentMeshCliRegistry } from "@agentmesh/runtime/src/cli-management.js";
import { updateStudioAdvancedSettings, type StudioAdvancedSettingsUpdateRequest } from "../advanced-settings.js";
import { StudioDiscoveryError } from "../discovery.js";
import { defaultGeneralSettingsPath, GeneralSettingsUpdateSchema, readGeneralSettings, updateGeneralSettings } from "@agentmesh/runtime/src/general-settings.js";
import { installStudioAgentSkills, installStudioCommandLineTool, readStudioCommandLineTool } from "../integrations.js";
import { readStudioCompatibility } from "../packet-browser.js";
import { readJsonBody, requireMethod, sendJson } from "../http-utils.js";
import type { RouteContext, RouteResult } from "./context.js";

export function handleSystemRoutes({ request, response, url, options }: RouteContext): RouteResult {
  const cwd = options.cwd;
  if (url.pathname === "/api/health") {
    if (!requireMethod(request, response, "GET")) {
      return;
    }
    sendJson(response, 200, { ok: true });
    return;
  }
  if (url.pathname === "/api/bootstrap") {
    if (!requireMethod(request, response, "GET")) {
      return;
    }
    const authenticated = Boolean(options.authToken);
    if (!authenticated && !options.allowUnauthenticatedBootstrap) {
      sendJson(response, 401, {
        error: "bootstrap requires launch auth",
      });
      return;
    }
    sendJson(response, 200, {
      schema_version: 1,
      authenticated,
      workspace: cwd,
      api_base_url: "",
    });
    return;
  }
  if (url.pathname === "/api/catalog") {
    if (!requireMethod(request, response, "GET")) {
      return;
    }
    return options.discovery.read("catalog", {
      cwd,
      ...(options.configPath ? { configPath: options.configPath } : {}),
    }).then(catalog => { sendJson(response, 200, catalog); });
  }
  if (url.pathname === "/api/compatibility") {
    if (!requireMethod(request, response, "GET")) {
      return;
    }
    sendJson(response, 200, readStudioCompatibility({ cwd, entrypoint: options.entrypoint }));
    return;
  }
  if (url.pathname === "/api/v1/update/check") {
    if (!requireMethod(request, response, "GET")) {
      return;
    }
    return checkAgentMeshUpdate()
      .then((report) => {
        sendJson(response, 200, report);
      })
      .catch((error) => {
        sendJson(response, 502, {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }
  if (url.pathname === "/api/desktop/integrations") {
    if (!requireMethod(request, response, "GET")) {
      return;
    }
    const checkCli = options.entrypoint === "desktop" && url.searchParams.get("checkCli") !== "false";
    const { registryFetch, ...localIntegrations } = options.integrations ?? {};
    return options.discovery.read("integrations", {
      cwd,
      entrypoint: options.entrypoint,
      integrations: localIntegrations,
    }).then(async (report) => {
      if (checkCli) report.command_line_tool = { ...await refreshAgentMeshCliRegistry(report.command_line_tool, registryFetch), supported: report.command_line_tool.supported };
      sendJson(response, 200, report);
    }).catch((error) => {
      sendJson(response, error instanceof StudioDiscoveryError ? 503 : 502, {
        ...(error instanceof StudioDiscoveryError ? { code: error.code } : {}),
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
  if (url.pathname === "/api/desktop/integrations/command-line-tool") {
    if (request.method === "GET") {
      return readStudioCommandLineTool({
        cwd, entrypoint: options.entrypoint, integrations: options.integrations,
        checkCliRegistry: url.searchParams.get("checkCli") !== "false",
      }).then(report => sendJson(response, 200, report));
    }
    if (!requireMethod(request, response, "POST")) {
      return;
    }
    return readJsonBody(request)
      .then(async (body) => {
        const result = await installStudioCommandLineTool(body, {
          cwd,
          entrypoint: options.entrypoint,
          integrations: options.integrations,
        });
        sendJson(response, 200, result);
      })
      .catch((error) => {
        sendJson(response, 400, {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }
  if (url.pathname === "/api/desktop/integrations/skills") {
    if (!requireMethod(request, response, "POST")) {
      return;
    }
    return readJsonBody(request)
      .then(async (body) => {
        sendJson(response, 200, await installStudioAgentSkills(body as Record<string, unknown>, {
          cwd,
          entrypoint: options.entrypoint,
          integrations: options.integrations,
        }));
      })
      .catch((error) => {
        sendJson(response, 400, {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }
  if (url.pathname === "/api/v1/settings/general") {
    const generalSettingsPath = options.generalSettingsPath ?? defaultGeneralSettingsPath();
    if (request.method === "GET") {
      sendJson(response, 200, readGeneralSettings(generalSettingsPath));
      return;
    }
    if (request.method === "PUT") {
      return readJsonBody(request)
        .then((body) => {
          sendJson(response, 200, updateGeneralSettings(GeneralSettingsUpdateSchema.parse(body), generalSettingsPath));
        })
        .catch((error) => {
          sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
        });
    }
    sendJson(response, 405, { error: "method not allowed" });
    return;
  }
  if (url.pathname === "/api/v1/settings/advanced") {
    if (request.method === "GET") {
      return options.discovery.read("settings", {
        cwd,
        ...(options.configPath ? { configPath: options.configPath } : {}),
      }).then(settings => { sendJson(response, 200, settings); });
    }
    if (request.method === "PUT") {
      return readJsonBody(request)
        .then((body) => updateStudioAdvancedSettings(body as StudioAdvancedSettingsUpdateRequest, {
          cwd,
          ...(options.configPath ? { configPath: options.configPath } : {}),
        }))
        .then((settings) => {
          sendJson(response, 200, settings);
        })
        .catch((error) => {
          sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
        });
    }
    sendJson(response, 405, { error: "method not allowed" });
    return;
  }
  return false;
}
