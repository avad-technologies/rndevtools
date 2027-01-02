# RN Devtools Desktop

An isolated Electron app for inspecting a running React Native development build. The renderer uses React, HeroUI, HeroUI Pro, Tailwind CSS, and a restrained Vercel-inspired visual system. Electron owns the local device broker and exposes only a narrow, typed preload API to the renderer.

## Desktop updates

On Apple silicon, the installed app checks the public AVAD Technologies
GitHub releases on startup and every six hours. The check includes desktop
previews and sends no workspace or device data. An offline check retries in
an hour. Set `RNDEVTOOLS_DISABLE_UPDATE_CHECK=true` in the app's launch
environment to disable these checks.

When a newer version is available, click **Update available** at the bottom
of either sidebar. **Update and Restart** downloads the selected macOS disk
image and checks its size, SHA-256, version, publisher and Gatekeeper status.
The installer replaces the running copy, attempts to restore active lanes
on their previous devices and ports, and leaves agent configuration alone.
Finish recordings and other tasks before restarting. If the new app fails
to start, the installer attempts to reopen the previous version.

## Tools

Connected app diagnostics:

- Network request history, saved filters and request comparisons
- Session trace with device-relative timing and a reviewable handoff
- Logger-backed, redacted console events
- Explicit storage adapters with protected values hidden
- TanStack Query queries, bounded sanitized payload previews, mutations, invalidate, and refetch actions
- Expo Router map, history, and allowlisted navigation
- Environment validation and health scoring
- Explicit Zustand store projections and change history, with confirmed Apply patch and Restore for stores declared restorable
- Guarded restore points for declared safe state sources, with rollback attempts
- JS responsiveness reviews with optional native UI/CPU/memory channels
- Targeted component registry with source, test ID, safe instance projection, measured bounds, and on-device highlight
- Broker, transport, runtime, privacy, and internal diagnostics

Local iOS Simulator tooling on macOS:

- Multi-Simulator fleet discovery, creation, cloning, boot/shutdown, erase/delete,
  installed-app inventory, process drill-down, disk inventory, and host/device metrics
- A warning after 30 minutes of inactivity by default, followed by shutdown five
  minutes later. Change the timeout in Settings or use **Keep awake** on a
  particular Simulator. Its lane, Metro and claim survive shutdown. A capture by
  its holder wakes it and reopens the lane's app at its first screen
- [Simulator pool management](#managing-your-simulator-pool) with temporary
  and permanent wake controls, guarded bulk shutdown, deletion protection and
  cleanup suggestions based on last use and runtime availability
- Experimental SimSlim profiles with compatibility gating, exact previews, checkpoints,
  verification, rollback, drift repair, capability doctor, sequential batches, and a notice
  when macOS has undone a profile
- Bundle-aware app install/launch/terminate, deep links, APNs payloads, permissions,
  location/routes, locale/time zone, appearance, Dynamic Type, status bar, keychain,
  pasteboard, and main-owned directory reveal actions
- Screenshots and H.264 recordings with crash recovery, private media URLs, retention,
  export/reveal/delete, and concurrent exact-UDID capture jobs
- Capture Design Studio with native PNG/JPEG composition, device treatment, canvas and
  background presets, metadata, rotation, fit/fill, shadows, and screenshot comparisons
- Versioned Automation recipes with exact targets, bounded concurrency, teardown,
  privileged-step approval, correlated local evidence, import/export, and cancellation
- Local Build Insights from user-selected `.xcresult` and DerivedData sources with
  12-month SQLite retention, full-history p50/p75/p95, seven-day averages, activity,
  and local JSON/CSV export. This initial foundation uses a local Node filesystem
  watcher and the supported public `xcresulttool build-results` view. That view
  does not report scheme, configuration, Xcode version, or reliable clean/incremental
  evidence, so those values remain explicitly unreported instead of being inferred.
  The Swift FSEvents adapter and versioned richer-metadata adapters remain deferred.
- Lanes: one git worktree on one Simulator with its own leased Metro port, so
  several branches and coding agents run side by side. Lanes refuse to steal a
  worktree, Simulator, or port; Metro health, agent attribution, and the Metro
  log are visible on the fleet wall and in the Lanes panel. Choose **Automatic**
  in **Start lane** to use the first free Simulator in the order set in Settings

  A lane's first dev-client launch, at its start or later, whoever runs it,
  terminates a running copy of the lane's app on its Simulator first, so the
  app starts fresh with the lane's Metro instead of staying registered as a
  debug target on the Metro another lane or a person pointed it at. That
  copy loses its in-memory state. A launch with the lane's full dev-client
  URL, an `expo-development-client` URL in any scheme whose `url` is the
  lane's Metro (`http://127.0.0.1:<port>` or `http://localhost:<port>`), as
  a lane started without a URL scheme has to be opened, is a dev-client
  launch too, so when it is the lane's first it restarts the app the same
  way. The lane names the app by the bundle identifier the worktree declared
  when the lane started: `lane.ios` in the app directory's `.rndevtools.json`,
  else `ios.bundleIdentifier` in its static `app.json`. Without a bundle
  identifier, or when the Simulator cannot terminate the app,
  the launch goes ahead without the restart, and the lane's Metro log, which
  the Lanes panel shows, says so. When an agent's `lane --operation up` or
  `launch` ran that launch itself, its result says so too, in `warnings`.
  When the Lanes panel ran it (a waiting agent start the user gave a
  Simulator included), or the launch was held back for the lane's local
  backend and opened in the background, the log alone has the note: the
  panel shows no receipt `warnings`. A deep link, another Metro's dev-client
  URL included, terminates nothing unless it is asked to restart, and leaves
  that first restart to the dev-client launch after it. Later launches
  restart the app only when asked to.

  A lane's Metro and the native build plan inherit the desktop's environment
  without the variables of an agent session the desktop may have been started
  from: `AI_AGENT`, `CLAUDECODE`, `DEBUG_CLAUDE_AGENT_SDK`,
  `RNDEVTOOLS_AGENT_SESSION_ID`, and every `CLAUDE_*` and `CODEX_*` variable.
  So do the `rndevtools` CLI the desktop runs for agent setup and its setup
  checks, which would otherwise act as that session, and the login shell the
  desktop asks for a PATH that finds Node when it was opened from Finder.
  Metro also never inherits `EXPO_PUBLIC_*`, `SUPABASE_*`, `PG*` or
  `RNDEVTOOLS_*`; a lane gets those only from the variables its app lists
  (see [App configuration for lanes](#app-configuration-for-lanes)), its lane
  environment's `metroEnv`, or its local backend. A lane's Metro binds to
  loopback and never advertises itself over Bonjour
  (`EXPO_UNSTABLE_BONJOUR=0`), which would announce the app's identity to the
  network and list every lane in each lane's dev launcher. The plan runs
  without `DEBUG`. To strip more, such as
  another harness's variables, start the desktop with
  `RNDEVTOOLS_CHILD_ENV_STRIP` set to comma-separated exact names and
  `NAME_PREFIX*` patterns, for example `EXAMPLE_AGENT_*,EXAMPLE_TOKEN` (at
  most 64 entries and 4,096 characters). A malformed list fails lane starts,
  Metro restarts, native plans and agent setup instead of letting through what
  it names, and no login shell is asked; a restart fails before it stops the
  lane's running Metro.
- A signed `rndevtools` local-agent CLI over a current-user `0600` Unix socket,
  including `lane --operation up|down|ls|status|launch|log` and agent skills
- Local Supabase per worktree (alpha): the Supabase tab (⌘8) tracks every native
  local Supabase stack on this Mac. For each one it shows the agent session, lane,
  Simulator and worktree/branch it belongs to. It starts, stops, resets, migrates,
  inspects, reads logs for and cleans up stacks, and lets lanes start the
  worktree's stack automatically. See [Local Supabase per worktree](#local-supabase-per-worktree-alpha).

Protocol v2 adds Simulator identity, explicit semantic elements and safe actions,
app-scoped network conditions, request/recipe correlation, and development camera
fixtures. Protocol v1 diagnostics remain accepted.

The app starts in a connection-ready state and shows real development devices as they connect. Set `RNDEVTOOLS_DEMO=true` when you deliberately want a simulated device for UI exploration. Multiple connected and recently disconnected devices are retained in the device picker.

### Inspect a session

Press **⌘K** or **Ctrl K** in either workspace to pin an app, open a tool or
find an action advertised by the connected client. Picking an action takes you
to its panel for review. Pinning the app leaves the Simulator control target
alone. In **Lanes**, a client must report both the matching Simulator UDID
and bundle identifier before it can be pinned from its checkout. The picker
still works for Android, physical devices and apps without a backend.

Use **Customize selected app label** to choose a name, icon and environment
label locally. A client speaking directly to this desktop can optionally
include a display hint in the hello message's `device` object.

```json
{
  "display": {
    "version": 1,
    "shortName": "Example",
    "environment": "Development",
    "icon": "layers"
  }
}
```

Only the version is required within `display`. The limits are 40 characters
for the short name and 32 for the environment. The icon can be `box`, `globe`,
`phone`, `layers` or `terminal`. Omit the descriptor for older desktop builds.
Labels affect presentation only. Desktop local settings take precedence.

- **Network → Open trace** freezes the selected request alongside route events,
  logs, the most recent query updates and frame samples. Select a mark or row
  to inspect it. An exact match requires a shared correlation ID. The next
  request to the same method, host and path within a minute is a possible
  retry. Nearby events use a two-second window on the device clock.
- **Handoff** previews up to 24 events before copying. Choose whether to include
  log levels and frame metrics. Paths, identifiers, bodies, headers and log
  messages stay out of the preview. Inspect the original details locally.
- **Network → Compare** pins a request. Choose another row to compare status,
  timing, byte counts and header counts. Drag the divider or focus it and
  use the arrow keys. **Saved filters** keeps up to eight text searches in
  memory for this connection. Segment presets can persist without search text.
- **Restore points** compares saved source previews and sizes. A matching
  preview cannot establish equality of the underlying values. **Remember
  exclusions** saves eligible source IDs only. The app controls dependencies,
  preflight and rollback. Protected storage and live data are unavailable here.
- Labels, saved segments and source exclusions use a local scope derived from
  the repository, bundle identifier, lane environment and app variant. Without
  a verified scope they last only for the session. Reconnecting resets live
  selections, pending confirmations and fetch profile drafts.
- **Diagnostics** reports the stream revision, sampled JSON size, IPC send,
  validation and renderer commit times. The initial snapshot is complete.
  Subsequent frames include the selected session and summaries for others.
  The Supabase view can request additional traffic metadata. Each revision is
  self-contained. A gap requests a new projection.

### Build a check from the app

1. In **Components**, inspect a registered target and create an assertion
   recipe or add the assertion to the open recipe. **Open in VS Code** needs
   a matching registered lane and confirmation. Only existing repository-relative
   JavaScript or TypeScript files inside the checkout are eligible.
2. Switch between tools while editing. Up to twelve dirty recipes stay in
   memory. Review changes to run and cleanup steps before saving. If another
   editor saves a new revision, duplicate your draft or discard edits and
   reload. Save before exporting or running.
3. For a visual check, use **Automation → Visual check** on a disposable
   Simulator. Review the exact targets and steps. The template captures a
   light baseline and a dark, larger-text variant. With a selected iOS app
   identifier it also relaunches in French. Cleanup sets Light and Large
   and relaunches without locale overrides when needed. It does not restore
   arbitrary previous settings. Select the first and last captures from one
   evidence target to compare them in the local gallery.

### Managing your Simulator pool

- **Keep a Simulator running.** Choose **Keep awake for 1 hour** in Simulators
  or in an idle warning. The hold ends early if the Simulator shuts down or
  RN Devtools quits. When it expires, an idle device gets a fresh five-minute
  warning before shutdown. Check the expiry time or end the hold in
  **Settings → Idle simulator shutdown**. The **Keep awake** switch saves a
  permanent exception. **Still using it** restarts the ordinary idle timer.
- **Shut down several devices.** In **Simulators → Select multiple**, RN Devtools
  skips devices that have lanes, claims, active jobs, recipes, slimming work or
  a wake exception. It checks again when each shutdown starts. The automatic
  idle timer still applies to inactive lanes and claims and preserves them.
- **Keep a device's data.** Turn on **Protect from deletion** in its details, or
  use **Protect selected** in **Clean up**. RN Devtools remembers each device by
  UDID and blocks erase and delete even after a rename or restart. Protected
  devices can still shut down. To unlock several, open **Clean up → Protected**,
  select them and choose **Remove protection**. This clears the selection and
  leaves their data intact.
- **Review disk usage.** Open **Simulators → Clean up**. Search by name, runtime,
  UDID or paired device. Filter by 30, 60 or 90 days of inactivity, or choose
  **Cannot boot**. **Largest first** puts large eligible devices first. Sizes
  are estimates because devices can share files. Suggestions include unpaired
  devices missing a runtime or device type, and devices unused for at least
  30 days. For a device with no boot history, age counts only when its creation
  date is known.
- **Delete only after review.** Review up to 20 names per confirmation. Hiding
  a device removes it from the selection. RN Devtools checks again before each
  deletion and skips devices that changed, are protected or came into use.
  Deleting a paired device removes the pairing, so both sides must be available
  for deletion. RN Devtools never deletes Simulators automatically.

### Android emulators

Open **Simulator → Android**. Install Android Emulator and Platform-Tools
in Android Studio's SDK Manager, then create an Android Virtual Device (AVD)
in Device Manager. The desktop checks `ANDROID_HOME`, `ANDROID_SDK_ROOT`
and the usual SDK location (`~/Library/Android/sdk` on macOS). For a custom
location, start the desktop with `RNDEVTOOLS_ANDROID_SDK` pointing to its SDK
root. The SDK is optional. Opening the Android panel or using the Android
tool starts discovery.

Boot a stopped AVD or select a running emulator. Install a trusted development
APK, choose the directory containing the Expo app and start a lane. The
preview takes periodic screenshots while visible. Tap or drag in the preview,
or use Back and Home. A viewer can watch an agent’s emulator while that
agent retains input control. For another viewer, select the exact serial
from the lane and use one controller at a time.

The desktop reads the scheme and package from the static Expo config.
For a dynamic app, put the development build's values in
`.rndevtools.json` beside the Expo config. The same file can contain
`lane.ios` and `lane.envNames`.

```json
{
  "lane": {
    "android": { "scheme": "example", "package": "com.example.app" }
  }
}
```

The CLI and the MCP tool named `android` use the same desktop service.
Start from the app directory. A new lane chooses a stopped AVD unless you
specify its name with `--avd` or select a running emulator with `--serial`.

```sh
rndevtools android --operation ls
rndevtools android --operation up --worktree "$PWD"
rndevtools android --operation status --worktree "$PWD"
```

If the APK is missing, the lane stays reserved. Use the serial returned
above for `SERIAL` and an absolute path to your APK for `APK`.

```sh
rndevtools android --operation install --serial "$SERIAL" --apk "$APK"
rndevtools android --operation launch --worktree "$PWD" --restart
rndevtools android --operation capture --serial "$SERIAL"
rndevtools android --operation input --serial "$SERIAL" --kind tap --x 0.5 --y 0.4
rndevtools android --operation down --worktree "$PWD"
```

Each Android lane gets a separate loopback Metro port from 8400–8499.
The emulator reaches the Mac through [10.0.2.2](https://developer.android.com/studio/run/emulator-networking-address).
RN Devtools leaves ADB forwarding alone. If Android prompts for nearby
device access, the development app may need it to reach local servers.
An online emulator and a connected diagnostics client are separate states.
For diagnostics, the app must also start the RN Devtools desktop client.

`down` stops that lane's Metro and leaves the emulator available.
Use `shutdown` with the exact serial only for an idle emulator you own.
If a device is replaced or ADB reconnects under another transport ID,
stop the disconnected lane and create it again. Give each agent a separate
app directory and AVD. A client with no native session ID gets one owner
per MCP server process. After restarting that process, use the desktop
to release its old lane. Multiple anonymous chats in that process share
the same owner.

Android support targets local Android Studio emulators and existing Expo
development APKs. Physical phones, automatic APK builds, the iOS build
cache, SimSlim and per-lane backend management are outside this workflow.

### App configuration for lanes

Add `.rndevtools.json` next to `app.json` to declare the inputs used by
Metro and native planning and select the iOS development client. Lanes
start Expo directly. If a package script sets a required build selector,
declare its name here and put its value in this worktree's `.env.local`.

```json
{
  "lane": {
    "envNames": ["EXAMPLE_VARIANT", "EXPO_PUBLIC_API_URL"],
    "ios": {
      "scheme": "exampleappdevelopment",
      "bundleIdentifier": "com.example.app.development"
    }
  }
}
```

`lane.envNames` lists 1 to 32 names, each of 1 to 64 capital letters, digits
and underscores that starts with a letter: build selectors and
client-visible settings. Each worktree
populates the app directory's ignored `.env.local` with their values using
its normal setup. Every Metro start reads the listed names, and only those,
from that file: a lane's start, and the restarts RN Devtools makes on its own
(a local backend that attaches late, ports that moved, a resumed lane). A
value changed in the file therefore reaches a running lane's Metro at its
next restart; replace the lane to apply it at once. A lane start reports a
missing or refused value, normally before it boots a Simulator. RN Devtools
never stores or echoes the values and takes them literally: unlike Expo's
own loader, it does not expand `${VAR}`. A listed name's value from the file
wins over one the desktop inherited. Native planning and installation also
check these values. Declaring `envNames` disables Expo's automatic dotenv
loading during native planning.

RN Devtools sets `EXPO_NO_DOTENV=1`, so Expo CLI loads no `.env` file into
Metro's process. Expo SDK 57's development bundle still reads `EXPO_PUBLIC_*`
itself from the app's `.env`, `.env.development`, `.env.local` and
`.env.development.local`, over Metro's environment, and rebuilds when they
change: the app sees those files' `EXPO_PUBLIC_*` values whatever Metro was
given. Listing a name puts its value in Metro's process, where
`app.config.js` reads it, and makes each lane start check that the worktree
has one.

RN Devtools refuses a listed name that:

- it sets on every lane's Metro: `NODE_ENV`, `RCT_METRO_PORT`,
  `EXPO_NO_DOTENV`, `EXPO_NO_INTERACTIVE`, `EXPO_NO_DEV_MENU`,
  `EXPO_UNSTABLE_BONJOUR`, `CI` and `NODE_OPTIONS`;
- Expo refuses to load from `.env` files, such as `NODE_PATH`, `LD_PRELOAD`
  and every `DYLD_*`;
- Expo CLI or Node reads only as it starts, never from an `.env` file:
  `EXPO_OVERRIDE_METRO_CONFIG`, `EXPO_PACKAGER_PROXY_URL`,
  `EXPO_UNIVERSE_DIR`, `EXPO_UNSTABLE_MCP_SERVER` and `OPENSSL_CONF`;
- names a credential: it contains `SECRET`, `SERVICE_ROLE`, `PASSWORD`,
  `PASSWD`, `PRIVATE_KEY`, `ROOT_KEY`, `DB_URL` or `DATABASE_URL`, or has an
  `ACCESS_TOKEN` or `AUTH_TOKEN` part. Keep upload credentials and server keys
  out of the list;
- a lane keeps out of Metro, as an agent session's variables and the names
  `RNDEVTOOLS_CHILD_ENV_STRIP` lists;
- the lane environment's `metroEnv` sets.

A name has one owner, since Expo would show the app the file's value while
the lane reported another. A listed name that the local backend sets (see
[Local Supabase per worktree](#local-supabase-per-worktree-alpha)) stays the
app's. With `--backend auto` the backend gives that lane none of its values
and starts no stack for it, and the lane's `backend` reads `skipped` with
reason `dotenv-shadowed`. With `--backend required` the start is refused
before the Simulator boots while local Supabase is on. While it is off, the
desktop learns which names the backend sets only once the Simulator has
booted, so the start is refused then, and the refusal says to turn local
Supabase on as well. When the app comes to list such a name while its lane
runs, the next lane up or Metro restart restarts Metro without the
backend's values, and a lane the desktop restored after a restart says
`needs-restart` until then. A `required` lane's Metro stops instead: its
lane up is refused, as a start is, and its Metro restart fails and says
why. Start it with `--backend auto` or `off` to keep the app's value. To
use the local backend, remove the name from `lane.envNames` and from the
app's `.env` files.

A value is refused when it is longer than 1,024 characters, holds a control
character other than a tab or a line break, or holds a Supabase secret key
or a URL with a password. Both files must be regular files, not symlinks:
`.env.local` of at most 256 KiB, `.rndevtools.json` of at most 16 KiB. Copy a
shared env file into the worktree rather than linking it.

The optional `ios` entry needs both `scheme` and `bundleIdentifier`. It wins
over `app.json` for the dev-client launch and its restart, and a lane reads
it once, when the lane is created: create a new lane after changing it.

Before building, run `rndevtools native --operation plan --worktree "$PWD"`
from the Expo app directory. If Expo evaluates to a different iOS bundle,
check the selected variant and merge `suggestedLaneConfig.lane.ios` into
the app's settings when it matches the intended development client. Keep
the existing `envNames`. Retry the plan after correcting the configuration.

The plan checks the RN Devtools cache and supports an explicit, local
`expo-build-disk-cache` directory under the app. It checks the exact
fingerprint and verifies the iOS bundle identifier and Simulator platform
for that disk cache. A result of `unknown` means the cache could not be
verified. Check the provider and artifact before requesting a build.
Planning never invokes a provider's download or cleanup hook.

### Share a Simulator with an embedded viewer

See [T3 Code, Claude Code and Codex](../../docs/AGENT_SIMULATOR_VIEWERS.md)
for each client's device picker, agent settings and a live handoff test.

Use the CLI bundled with the running desktop. In `rndevtools doctor`, check
`result.laneFeatures.status` and `result.laneFeatures.worktreeConfig`. Use
version 0.3.0 or later and its bundled CLI. The original 0.2.1 preview needs a manual
DMG upgrade before the desktop can offer updates.

1. Run `rndevtools agents` and `rndevtools lane --operation ls`. To observe an
   existing lane, skip straight to step 3. Only the owner should start an app,
   install a client or send input.
2. For a new lane, run `rndevtools lane --operation up --worktree "$PWD" --backend off --launch=false`
   from the app directory if you want no managed local backend. Automatic
   selection skips booted and transitioning devices. To use a specific
   Simulator you control, add `--udid` with its exact ID. Check the native
   build plan for that device, then use `rndevtools lane --operation launch --lane-id LANE_ID`
   when ready. The first dev-client launch can restart the app.
3. Run `rndevtools lane --operation status --worktree "$PWD"` or pass
   `--lane-id LANE_ID` instead of the path. This reads the existing lane
   without starting Metro, claiming a device, or relaunching the app.
4. In Codex, Claude Code, T3 Code or another client that supports attaching to
   an existing Simulator, select the exact `simulatorUdid`. Leave automatic
   build, boot, app launch and Metro startup off in that viewer. Use one
   input controller at a time. External tools can bypass RN Devtools holds.
   If the viewer manages its own device or Metro, use a separate Simulator
   and port.

`metro: ready` describes the packager. `appConnection: connected` means one
online app session matches both the booted Simulator and the lane's bundle
identifier. Verify the intended screen separately. For `unconfirmed` or
`ambiguous`, compare the sessions in `doctor` before targeting app commands.
Apps without the RN Devtools integration can run without a broker session.

## Run locally

From the monorepo root:

```bash
pnpm --filter @rndevtools/desktop dev
```

`dev` runs the diagnostics UI with hot reload. For full Simulator control on
macOS, quit any running RN Devtools desktop and run:

```bash
pnpm --filter @rndevtools/desktop dev:simulator
```

Set up an Apple Development certificate once in **Xcode → Settings →
Accounts → Manage Certificates**. The command selects the installed identity,
reads its team ID, builds and verifies the desktop and its Go and Swift
helpers, then opens the signed app under `release/development-app`. If
multiple eligible development identities match, set `CSC_NAME` to the desired
certificate fingerprint. Rerun the command after source changes. To produce a
local DMG, use the [local packaging command](../../docs/RELEASING.md#local-development-candidate).
For agent setup with a released desktop, use the
[one-command install](../../docs/FRESH_MAC_SETUP.md#install-and-connect-in-one-command).

The pinned Electron release has no install hook, so `pnpm install` deliberately
does not fetch the runtime. The first `dev` or `start` prints
`Downloading Electron binary...` and pulls roughly 110 MB from GitHub releases
into `node_modules/electron/dist`; every later run reuses it. `package` and
`make` never use that copy: electron-builder downloads the same zip through its
own `@electron/get`, reuses one already in Electron's cache
(`~/Library/Caches/electron` on macOS), and still fetches `SHASUMS256.txt` on
every run. Packaging offline therefore needs a seeded `SHASUMS256.txt-45.8.2`
(named for the pinned version) in that cache root, or electron-builder's
`electronDist` option. On an offline machine or behind a proxy, set
`ELECTRON_MIRROR` before the first run; it applies to both downloads.

The mobile diagnostics client starts only when the host's
`shouldStartDesktopClient({ isDevelopmentBuild })` check passes: in a
development build, outside tests, and unless
`EXPO_PUBLIC_DESKTOP_DEVTOOLS_DISABLED=true`. Hosts pass their own
development-build flag (the Expo demo passes `__DEV__`), so preview and
production builds never dial the broker.

The broker listens on `ws://127.0.0.1:47931/device` by default. Expo simulators discover loopback and the Expo development host automatically. If that port is occupied, both sides try the next nine ports.

Useful commands:

```bash
pnpm --filter @rndevtools/desktop quality
pnpm --filter @rndevtools/desktop check:dead-code
pnpm --filter @rndevtools/desktop build
pnpm --filter @rndevtools/desktop package
pnpm --filter @rndevtools/desktop make
```

`package` creates an unpacked, locally runnable app in `apps/desktop/release`. `make` creates the configured platform artifacts: DMG and ZIP on macOS, NSIS on Windows, or AppImage and DEB on Linux. Distribution releases still require the normal platform signing and notarization credentials.

The app icon source is [`build/icon-source.png`](build/icon-source.png): the approved
phone-and-inspection-target artwork, with transparent margins. After replacing it,
regenerate the committed 1024px PNG and macOS ICNS assets on a Mac:

```bash
pnpm --filter @rndevtools/desktop icons:generate
```

Simulator mutations and native helpers are macOS-only. On Windows and Linux, the
connected-app diagnostics continue to work and Simulator workspaces present a bounded
unsupported state rather than attempting to execute bundled macOS tools.
The main process validates and atomically persists an explicitly selected Xcode
developer directory, restores it before helper discovery on restart, clears stale
selections safely, and forces capability rediscovery after a selection changes.

Native source gates and both-architecture builds:

```bash
pnpm --filter @rndevtools/desktop native:check
pnpm --filter @rndevtools/desktop native:build:all
pnpm --filter @rndevtools/desktop native:verify
pnpm --filter @rndevtools/desktop native:verify:capabilities
```

`native:check` requires Go 1.27, `govulncheck`, and the Xcode Swift toolchain. Generated
native binaries are ignored by Git and are rebuilt, hashed, signed, and verified by the
macOS package job.

## Connect a physical device

Loopback is the safe default. The broker itself speaks plaintext WebSocket, while the mobile client requires TLS for every non-loopback address. To connect a physical device, bind the broker to the computer's specific development-network address, put an authenticated TLS terminator or secure tunnel in front of it, and give the mobile development build the resulting `wss://` URL with a token of at least 16 characters:

```bash
RNDEVTOOLS_BIND_ADDRESS=<computer-lan-ip> RNDEVTOOLS_TOKEN=<long-random-token> pnpm --filter @rndevtools/desktop dev
# From your app's directory:
EXPO_PUBLIC_DESKTOP_DEVTOOLS_URL='wss://<tls-endpoint>/device?token=<long-random-token>' npx expo start
```

The desktop Diagnostics panel lists the broker endpoints. Treat a tokenized URL as a development credential and do not paste it into tickets or logs. `RNDEVTOOLS_PORT` changes the initial port; if it is occupied, the broker tries the next nine ports. An explicit mobile URL should include the selected port when the TLS endpoint does not use its protocol default. Set `EXPO_PUBLIC_DESKTOP_DEVTOOLS_DISABLED=true` to disable the development client.

Wildcard binding is intentionally a second opt-in. If a local setup truly requires `0.0.0.0` or `::`, also set `RNDEVTOOLS_ALLOW_WILDCARD=true`; prefer an exact interface address because wildcard binding can include VPN and other unintended adapters. Never expose the plaintext broker directly to an untrusted network.

Diagnostic payloads are metadata-only by default. A host that deliberately needs sanitized query values or HTTP bodies opts in per plugin, with `createQueryPlugin({ captureData: true })` and `createNetworkPlugin({ captureBody: true })`; both default to `false`. Assume any opted-in payload can contain application data, and keep the connection local and temporary.

## Local Supabase per worktree (alpha)

The Supabase tab (Simulator workspace, Backend group, ⌘8) runs one native local
Supabase stack per git worktree and branch. It uses the Supabase CLI's
experimental stack backend: no Docker, automatic loopback ports, and about
160 MiB per idle stack. Design, measurements, the full UI specification and the
as-built notes are in [`experiments/supabase-backends/`](experiments/supabase-backends/).

### Requirements

- **This Mac:** Apple silicon with macOS 14 or later.
- **Turn it on:** Supabase › Turn on local Supabase. It is off by default, and
  nothing is probed or spawned while it is off.
- **The repository:**
  - opts in with `stack = true` under `[experimental]` in `supabase/config.toml`.
    CLI v3 also supports `enabled = true` under `[experimental.stack]`. RN Devtools
    leaves projects with `config.json` or `config.jsonc` in observation mode.
    Let the CLI assign ports and disable Studio and analytics until needed
    (see [`examples/expo-demo/supabase`](../../examples/expo-demo/supabase/config.toml));
  - pins `supabase` exactly as a devDependency. RN Devtools runs the worktree's own
    CLI. Verified releases are 3.6.0, 3.5.0 and 2.121.0.

On CLI v3, **Pre-download services** uses `stack install --runtime native` to
cache missing artifacts without starting or stopping any stack. This operation
and a first start can create or update `supabase/supabase.lock` in the project.
Review changes to this file alongside the project's Supabase configuration.
See [Supabase's runtime guide](https://supabase.com/docs/guides/local-development/docker-and-native-runtimes)
and [CLI v3 migration guide](https://supabase.com/docs/guides/local-development/cli/migrating-to-v3).

### What it does

- **Native only.** It creates every stack with `--runtime native` and never uses
  `auto` or Docker. After every start it runs `lsof` over the stack's process
  tree and stops the stack if anything listens beyond loopback. A Docker or
  Podman stack it finds is flagged as LAN-exposed; one on a worktree RN Devtools
  manages is stopped once and never attached.
- **Lanes.** A lane on a development worktree starts or resumes that worktree's
  stack while the Simulator boots. Its Metro gets only the stack's API URL and
  publishable key, under variable names you configure in the tab's settings.
  A lane whose app lists one of those names in `lane.envNames` keeps the
  app's values instead, and a `--backend required` start is refused (see
  [App configuration for lanes](#app-configuration-for-lanes)).
- **Agents.** Agents use `rndevtools supabase --operation up|down|ls|status|env|reset|log|destroy`,
  or the `supabase` MCP tool, plus the worktree's own `supabase … --local` data
  commands. `rndevtools setup` installs the `rndevtools-supabase` skill and a
  hook that steers agents away from hand-run lifecycle commands while RN Devtools
  manages the worktree. Destroying, or resetting a stack another session holds,
  becomes a request you approve.
- **Holds and cleanup.** Stacks are held by lanes, agent sessions and your pins,
  like Simulators. One stops 60 s after its last holder releases it, 10 min after
  a Claude Code holder's process has exited (a session an application runs through
  the Agent SDK first gets an hour to resume), or at once when its worktree is
  deleted. A Codex holder keeps its hold until it releases it or its session-end
  hook runs, because an idle Codex chat is no proof that the session ended, and
  so does a holder known only by `RNDEVTOOLS_AGENT_SESSION_ID`, whose end RN
  Devtools cannot see. Data is kept. Destroying is never automatic: Clean up
  suggests orphaned, stale-branch and long-stopped stacks with their sizes.
- **Branch switches.** Stack identity includes the git branch. RN Devtools follows
  a held stack to the new branch after HEAD has been stable for 30 s and no rebase
  or merge is running, and switching back reattaches the old one. Following from
  the stack's notice, or an agent's `up`, skips the 30 s wait.
- **Confirmations.** Destroy, reset, recreate, enabling Studio, stopping a stack
  RN Devtools didn't start, turning the feature on or turning it off while
  managed stacks run, settings that weaken a safeguard, and approving an agent's
  destroy or reset go through a native dialog with Cancel as the default and a
  one-time token. Database changes run only from the stack's own worktree, and
  only while that worktree is on the stack's branch.

### Trade-off

Supabase recommends Docker for several local projects on one machine. Native
stacks share this Mac's process table, the default local keys are public
constants shared by every stack, and `supabase_admin` is trusted on loopback.
Treat local Supabase as single-user-Mac tooling: stacks are separate databases,
not isolated tenants.

## Security and privacy boundaries

- The Electron renderer runs sandboxed with context isolation, no Node integration, a Content Security Policy, denied popups/navigation, and a frozen preload bridge.
- Packaged binaries disable Electron's Node and inspect escape hatches, require ASAR loading, and enable embedded ASAR integrity validation.
- The broker binds only to loopback unless LAN access is explicitly enabled with a sufficiently long token.
- Connection count, pre-parse message rate, 16 MiB mobile snapshot envelopes at the broker (the mobile client additionally caps its own outgoing snapshot at 8 MiB), aggregate retained snapshot bytes, diagnostic history, and renderer state broadcasts are bounded.
- Incoming messages and renderer actions are schema-validated. Mobile actions are additionally constrained to per-tool command allowlists.
- Console and network payloads use bounded, redacted collectors; query data and HTTP bodies are opt-in even in development. Secure storage values never cross the bridge.
- Zustand and component inspection use explicit registries; there is no global store or React-tree crawl.
- Restore points contain only sources declared safe to restore. A restore attempts rollback from a safety copy if a source fails, but independent state adapters cannot provide true atomic transactions.
- Recently disconnected sessions are retained for 24 hours for comparison, in memory only.
- Simulator commands always resolve a fresh canonical UDID and use fixed executables,
  argument arrays, minimal child environments, bounded output/timeouts, and per-target
  mutation serialization. They never traverse the mobile WebSocket.
- Simulator media is stored under the app data directory and served only through opaque
  `rndevtools-capture://` IDs. Renderer APIs never accept or return filesystem paths.
- SimSlim mutations are off by default. Destructive actions and experimental mutations
  use short-lived confirmations bound to the exact sender, target, and normalized payload.
  The signed Swift host additionally authenticates the packaged Electron parent and gives
  the signed Go helper a one-shot operation/UDID/exact-request authorization on inherited
  FD 3. A private marked FD 4 control pipe handles graceful cleanup and rollback without
  relying on process-signal delivery. Direct, unsigned-development, and ad-hoc helper mutation attempts fail closed;
  read-only inspection remains available.
- Build artifacts, captures, process data, recipes, and evidence remain local. Build source
  paths stay in Electron main and never cross the preload boundary.
- Local Supabase keys, the database URL and CLI output stay in Electron main. The
  renderer receives loopback URLs, ports, ids and redacted, bounded text. Copying a
  key or psql command happens in main, and main clears the clipboard 60 s later if
  it still holds that text. The Supabase CLI runs with an allowlisted environment
  from a neutral working directory, with telemetry and update checks off. Nothing
  Supabase-related crosses the unauthenticated broker.

This remains an internal development tool. Do not enable its mobile client in release builds or expose the LAN broker on an untrusted network.

## HeroUI Pro installation

HeroUI core and HeroUI Pro are intentionally used together. Pro supplies the dense data-grid, native select, and empty-state primitives; core supplies the remaining controls. A clean install must be authenticated for the licensed Pro package. Developer machines can use the HeroUI CLI login, while CI should provide its HeroUI auth token through the secret environment rather than committing credentials.

## Architecture

```text
App dev build         ── WebSocket protocol v1/v2 ── DesktopBroker
                                                        │
HeroUI renderer ── frozen, typed preload bridges ── Electron main
                                                        ├── fixed xcrun simctl adapter
                                                        ├── signed Go SimSlim helper
                                                        ├── signed Swift native host
                                                        ├── capture / recipe / build stores
                                                        └── private local-agent socket
```

The wire contract is versioned and its device/snapshot DTO is shared by the mobile
projector and desktop Zod boundary. Protocol v2 features are capability-gated; v1 remains
available for the original diagnostics. Tool snapshots are complete, atomic replacements;
a client that omits a projection is rejected so stale and fresh state cannot be mixed.

ScreenCaptureKit live mirroring/audio, the whole-Simulator Network Extension, and
arbitrary-app XCTest accessibility are shown as capability-gated advanced providers. They
are not silently approximated: raw `simctl io` capture, app-scoped network profiles,
and semantic actions remain the supported fallbacks until those separately signed,
permissioned providers are available.
