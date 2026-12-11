import type { ServerResponse } from "node:http";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

export function sendBuiltStudioAsset(
  response: ServerResponse,
  assetDir: string,
  requestPath: string,
  extraHeaders: Record<string, string> = {},
): boolean {
  const assetPath = resolveBuiltStudioAssetPath(assetDir, requestPath);
  if (!assetPath) {
    return false;
  }
  response.writeHead(200, {
    "content-type": contentTypeForPath(assetPath),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  response.end(readFileSync(assetPath));
  return true;
}

function resolveBuiltStudioAssetPath(assetDir: string, requestPath: string): string | undefined {
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(requestPath);
  } catch {
    return undefined;
  }
  const relativePath = decodedPath.replace(/^\/+/, "");
  const pathSegments = relativePath.split(/[\\/]+/);
  if (
    relativePath.length === 0
    || relativePath.includes("\0")
    || pathSegments.includes("..")
  ) {
    return undefined;
  }
  try {
    const root = realpathSync(assetDir);
    const candidate = path.resolve(root, relativePath);
    if (!isPathInside(candidate, root)) {
      return undefined;
    }
    if (!existsSync(candidate) || !statSync(candidate).isFile()) {
      return undefined;
    }
    const realCandidate = realpathSync(candidate);
    return isPathInside(realCandidate, root) ? realCandidate : undefined;
  } catch {
    return undefined;
  }
}

function isPathInside(candidate: string, root: string): boolean {
  const normalizedRoot = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return candidate === root || candidate.startsWith(normalizedRoot);
}

function contentTypeForPath(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case ".css":
      return "text/css; charset=utf-8";
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    default:
      return "application/octet-stream";
  }
}
