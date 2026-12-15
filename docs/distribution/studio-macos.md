# AgentMesh Studio macOS Distribution

`schema_version`: 1

This document defines the current macOS distribution path for `AgentMesh.app`.
The packaged app is distributed outside the Mac App Store as a non-notarized
Apple Silicon DMG signed with the project's self-signed team certificate.
Starting with `0.1.11`, later app versions can be delivered through Tauri
updater archives signed by the dedicated updater key.

## Source References

- Tauri distribution: <https://v2.tauri.app/distribute/>
- Tauri macOS signing: <https://tauri.app/distribute/sign/macos/>
- Tauri updater plugin: <https://v2.tauri.app/plugin/updater/>
- Tauri sidecar packaging: <https://v2.tauri.app/develop/sidecar/>

## Local Unsigned Smoke

Use this before opening a release PR:

```sh
npm run studio-desktop:package:dev
```

The smoke builds the TypeScript runtime, validates the Tauri app identity,
DMG target, icon source, updater artifact configuration, example update
metadata, app-managed runtime entrypoint, and generated sidecar bundle.

The sidecar bundle step creates a target-triple launcher such as
`dist-node/apps/studio-desktop/sidecar/agentmesh-studio-sidecar-aarch64-apple-darwin`
and copies the Node runtime to `dist-node/apps/studio-desktop/sidecar/node`.
It also stages production runtime dependencies under
`dist-node/apps/studio-desktop/runtime-node_modules`; Tauri maps that staging
directory to packaged `Resources/dist-node/node_modules`. The launcher executes
bundled Node directly and does not resolve global `node`, global `agentmesh`,
`pnpm`, or `npx` through `PATH`.

The Tauri resource map includes the desktop host, App Server, runtime/core/sdk
packages, Studio Web assets, sidecar launcher directory, runtime dependencies,
Skill template resources, and runtime code needed by the integration panel.
Desktop Studio itself still uses the
App Server/runtime path and does not call through the CLI package.

To inspect only the local sidecar bundle proof:

```sh
npm run studio-desktop:sidecar:bundle
```

When the packaging host has Rust and the Tauri CLI installed, the equivalent
unsigned bundle command is:

```sh
npx tauri build --config apps/studio-desktop/src-tauri/tauri.conf.json --bundles app,dmg --debug
```

The latest internal unsigned local artifact is:

- `apps/studio-desktop/src-tauri/target/debug/bundle/dmg/AgentMesh_0.1.2_aarch64.dmg`
- SHA-256:
  `5ca5a3901c2f05d5d4ab1f64c82c9ef282cad7e5a22df3854d1be36d86e972c7`
- Evidence: `docs/reviews/studio/p3-internal-dmg-2026-05-17.md`

This artifact is internal-only. It is unsigned, not notarized, and not suitable
for public/customer distribution.

### Internal Unsigned First Open

For internal smoke only:

1. Open the DMG and drag `AgentMesh.app` to `/Applications`.
2. First launch may require right-clicking `AgentMesh.app` and selecting Open.
3. If Gatekeeper quarantine blocks the app, remove quarantine from the installed
   copy:

```sh
xattr -dr com.apple.quarantine /Applications/AgentMesh.app
```

Do not use the quarantine command as the default release instruction. Published
unsigned builds should first use right-click Open or approval in System Settings
/ Privacy & Security; quarantine removal is an explicit local troubleshooting step.

## Re-signing a Locally Replaced Trial App

When you replace the Rust binary inside an already installed development copy
(for example `/Users/zz/Applications/AgentMesh Workspace Client Verified.app`)
with a fresh `cargo build` output, sign the whole app again before launching:

```sh
cp apps/studio-desktop/src-tauri/target/debug/agentmesh-studio-desktop \
  "/path/to/App.app/Contents/MacOS/agentmesh-studio-desktop"
chmod +x "/path/to/App.app/Contents/MacOS/agentmesh-studio-desktop"
codesign --force --deep --sign - \
  --identifier dev.agentmesh.studio.workspaceclient.verified \
  "/path/to/App.app"
```

`cargo build` produces a linker-signed executable whose `Info.plist` is not
bound to the signature. macOS then refuses notification authorization for the
bundle (`granted=0`, `UNErrorDomain error 1`, `auth=0`), which also disables the
Dock badge: `setBadgeCount` and `NSDockTile.badgeLabel` both do nothing.
Re-signing the bundle restores authorization; verify with `codesign -dv` that
the identifier is the app's bundle id and that `Info.plist entries` is greater
than zero. This only applies to local development/trial installs; packaged
releases are signed by the release path.

## Team Code Signing

The project has no Developer ID, so release builds are signed with a self-signed
certificate named `AgentMesh Team Signing`. This is not public distribution:
Gatekeeper still requires right-click Open on first launch. The point is a
stable signature. An ad-hoc signature's designated requirement is the cdhash,
so every rebuild looks like a different app to macOS and Full Disk Access and
similar TCC grants are silently dropped on update. A certificate gives the
designated requirement

```text
identifier <bundle-id> and certificate root = H"<certificate-hash>"
```

which survives rebuilds and app versions as long as the key material is the same.

### Identity Setup

```sh
scripts/macos/signing-identity.sh create      # owner: new identity, writes key material
scripts/macos/signing-identity.sh import id.p12   # team member: shared identity
scripts/macos/signing-identity.sh show
```

Both commands store `key.pem`, `cert.pem`, `id.p12`, `password.txt`, and
`identity` under `~/.config/agentmesh/signing` (mode 0600) and import the
certificate into the login keychain trusted for Code Signing. Allow `codesign`
access when the keychain asks, and use "Always Allow" so release builds do not
prompt. Back up that directory somewhere private: it is the only thing that can
sign updates macOS will accept as the same app.

### Release Build

`scripts/github-release.mjs` resolves the identity from `APPLE_SIGNING_IDENTITY`
or `~/.config/agentmesh/signing/identity`, then:

1. runs `scripts/sign-native.mjs` on `dist-node/apps/studio-desktop` so the
   bundled Node runtime (with hardened-runtime entitlements from
   `scripts/macos/node-entitlements.plist`), `pty.node`, `spawn-helper`, sharp,
   and libvips carry the team signature before Tauri copies them into
   `Resources`;
2. passes `APPLE_SIGNING_IDENTITY` to `cargo tauri build`, which seals the App
   and the DMG;
3. mounts the DMG and verifies the App, Node runtime, PTY, and DMG signatures
   before any asset is uploaded.

A build without a usable identity fails. `--ad-hoc` is the explicit opt-in for
a local unsigned build and prints a warning that TCC grants will reset.

Developer ID + notarization remains the only path for public distribution; see
`npm run studio-desktop:package:signed` for that future gate.

### Teammate Install

Installing a team build needs nothing but the DMG: no Node, no CLI, no
certificate, no private key. Only people who build releases need the identity.

1. Download and open the DMG, then drag `AgentMesh.app` to `/Applications`.
2. First launch: right-click the App and choose Open (macOS 15+: System Settings
   → Privacy & Security → Open Anyway). Without a notarized Developer ID,
   Gatekeeper requires this once per manual install; in-app updates do not
   trigger it again.
3. Grant Full Disk Access or other permissions when the App first asks. The
   stable signature keeps those grants across updates; a manual reinstall DMG
   keeps them too, because the designated requirement does not change.

Trusting the certificate locally is optional and does not change Gatekeeper's
first-open behavior; do not ship the certificate as if it made the build
notarized.

## Updater-Signed Release Build


Updater signing secrets must come from the environment or the macOS keychain.
Do not commit private updater keys, passwords, or generated signatures. The
current `release:assets` path builds a debug DMG signed with the team
certificate while signing the Tauri app archive used by the updater.

Required updater environment:

- `TAURI_SIGNING_PRIVATE_KEY`: private key used to sign updater artifacts.
- `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: private key password.

`APPLE_SIGNING_IDENTITY` selects the team code signing identity; see
[Team Code Signing](#team-code-signing). `APPLE_ID`, `APPLE_PASSWORD`, and
`APPLE_TEAM_ID` remain reserved for the Developer ID/notarized path and are not
required for a team build.

The updater public key is committed in
`apps/studio-desktop/src-tauri/tauri.conf.json`. The matching private key and
password remain outside git and are provided only to the release build.

Run the stricter future signing/notarization gate in a certificate-capable environment:

```sh
npm run studio-desktop:package:signed
```

In an environment without certificates, use a dry run to verify the gate and
the expected missing variables:

```sh
npm run build
node dist-node/apps/studio-desktop/src/sidecar-bundle.js --verify
node dist-node/apps/studio-desktop/src/distribution-smoke.js --mode signed --dry-run
```

The current release asset command is:

```sh
npm run release:assets
```

## App-Managed Updates

`AgentMesh.app` updates the app-bundled Studio host, App Server, UI assets, and
sidecar app-runtime entrypoint together. That entrypoint is not the
PATH-visible `agentmesh` tarball command. An app update must not mutate or
replace a global npm install of `agentmesh`.

The default stable updater endpoint is configured in
`apps/studio-desktop/src-tauri/tauri.conf.json`. Channel metadata examples live
under `apps/studio-desktop/distribution/`:

- `latest.stable.darwin-aarch64.example.json`
- `latest.beta.darwin-aarch64.example.json`

After bootstrap, the main WebView navigates to the authenticated App Server at
`http://127.0.0.1:<ephemeral-port>`. The main Tauri capability therefore grants
updater and restart IPC only to bundled local content and the exact loopback
URLPattern `http://127.0.0.1:*`. It does not grant those commands to
`localhost`, other IP addresses, HTTPS origins, or public remote content, and
it grants no filesystem or shell command permissions.

Each current release must publish:

- team-signed, non-notarized Apple Silicon DMG for direct installation
- signed app archive used by Tauri updater
- updater signature for that app archive
- channel metadata JSON pointing at the archive and signature

Validate metadata shape with:

```sh
npm run studio-desktop:update:metadata
```

## Channel Boundary

- Stable is the default app channel.
- Beta is opt-in and uses a separate metadata endpoint.
- The npm CLI is a separate developer distribution channel. `npm update -g
  agentmesh` affects the terminal CLI install only; app-managed updates affect
  `AgentMesh.app` only.
- A DMG-only install is enough for Desktop Studio, but not for entry-agent
  orchestration. Codex, Cursor, Antigravity CLI, OpenCode, and Claude Code
  Skills need a PATH-visible `agentmesh` chosen by the user.
- The Settings / Agent Integrations command-line action detects the actual
  PATH-visible CLI version and installs or updates `@jinhx128/agentmesh@latest`
  through public npm without asking for a bin path.
- The Settings / Agent Integrations "Install Agent Skill" app action lets the
  user choose targets rather than installing all host integrations. The
  currently supported choices are `codex`, `cursor`, `antigravity`, `opencode`,
  and `claude`.

## In-App Update Migration

The stable updater endpoint is
`https://github.com/jinhx128/agentmesh/releases/latest/download/latest.json`.
Each release uploads a signed macOS app archive, its `.sig`, and `latest.json`.
Settings / About checks, downloads, verifies, installs, and relaunches through
the official Tauri updater and process plugins.

`0.1.10` does not contain the updater implementation. Users on that version
must manually install the first updater-enabled `0.1.11` DMG once. After
`0.1.11` is installed, later updater-enabled versions can update in-app.
