# Set up RN Devtools on another Mac

## Install and connect in one command

On an Apple silicon Mac, Codex and Claude Code can run this command from a
checkout of this repository. You can also run it from Terminal.

```sh
bash scripts/setup-macos.sh
```

The script downloads the 0.4.0 GitHub preview, checks the app version and
publisher’s signature, and confirms Gatekeeper acceptance. It installs a new
copy in `~/Applications` or upgrades an older publisher-signed copy in its
existing location. It reuses a copy at the same or a newer version. Use
`--dmg /absolute/file.dmg` to install from an official notarized disk image
already on the Mac.

An upgrade stages the verified app before quitting RN Devtools. It saves the
active lanes and resumes them on their original Simulators and Metro ports. It
also checks that each lane returns to its saved Supabase instance. If the new
desktop fails to start, the installer reopens the previous app. If a lane
can’t be recovered, the installer reports it and keeps the plan so you can
rerun setup after resolving the error.

Setup opens the desktop, registers the bundled CLI and MCP server with both
agents, installs their skills, and checks the connection. Use `--agents codex`
or `--agents claude` to configure just one. Start a new agent session to load
the tools.

The download includes the desktop and native helpers. It needs no local
signing certificate, Go, Swift build tools, or HeroUI Pro token. The script
uses the selected user's normal macOS session and agent permission settings.
The default installer sets up both agents' MCP and skills and installs Codex command
rules. To build or run changes to RN Devtools itself, see
[local desktop development](../apps/desktop/README.md#run-locally).

To keep existing shell rules, hooks and simulator viewers, install the DMG
manually and run the bundled CLI with the following options. Adjust the path
if you installed it in your home directory.

```sh
"/Applications/RN Devtools.app/Contents/Resources/native/rndevtools" setup --agents codex,claude --no-hook
```

## Prerequisites

- For iOS, full Xcode, an accepted Xcode license, and an available iOS Simulator runtime.
  Use **Get started → Check your Mac** to select Xcode and check its runtime.
- For Android in 0.3.0 and later, install Android SDK Platform-Tools and
  Android Emulator and create an Android Virtual Device. Under **Simulator →
  Android**, choose a stopped device and install your development APK.
  See [Android emulators](../apps/desktop/README.md#android-emulators).
- The consuming project's Node version, package manager, and installed
  dependencies. Confirm `node --version` in a new Terminal. RN Devtools checks
  for an executable Node in the workspace or on PATH before starting a lane.
  When Finder's environment lacks Node, RN Devtools reads the login shell
  PATH and retries once if the first lookup finds no usable Node. If Terminal
  can find Node and the app still can't, quit RN Devtools and run
  `"/Applications/RN Devtools.app/Contents/MacOS/RN Devtools"` from that terminal
  to give the app the same PATH.
- For managed local Supabase: Apple silicon, macOS 14 or newer, and the project's
  own supported Supabase CLI. The bundled Expo demo pins a verified CLI. Run
  `rndevtools doctor` to see the exact CLI gate for another project; do not
  assume a globally installed CLI or a different major version is supported.

## Connect an already installed desktop manually

Use **Get started → Choose extras → Coding agents → Set up**, or run:

```sh
"/Applications/RN Devtools.app/Contents/Resources/native/rndevtools" setup
```

Restart the coding agent after registration to load the MCP configuration and
Codex command rules. If using the short command in Terminal, put
`~/.local/bin` on the shell PATH. The default Codex setup in 0.2.1 and later needs
no hook review. With 0.2.0, use the install script above for hook-free setup.
Use `rndevtools setup --agents codex --remove-codex-hooks` to switch an older
installation to command rules alone. Run
`rndevtools doctor` and inspect any `skip` in the setup report.

Open **Setup → Choose extras → Agent setup check** before and after registration.
After setup it remains under **Lanes → Agents**. Review overlapping simulator
controllers, choose the relevant project, and use the scoped repair/Undo
buttons. Reload the affected client, then run the connection test. Optional
Codex hooks keep their approval while the definition stays unchanged.
See [agent setup checks](AGENT_SETUP_CHECK.md) for repair scope and coverage.

Setup preserves existing MCP approval settings, environment, disabled state,
and longer timeouts. Agent tool approval is separate from RN Devtools' resource
ownership checks and macOS permissions. See the
[agent permission reference](../apps/desktop/native/rndevtools-cli/README.md#agent-permissions).

In a trusted workspace, Claude Code loads the user-scoped RN Devtools hooks
from its settings. A headless Claude run needs tool permission for the MCP
operations it uses. This command allows the read-only simulator check.

```sh
claude -p 'List the booted iOS simulators.' --allowedTools mcp__rndevtools__simulators
```

Enable **Local Supabase** and **SimSlim** in their desktop tabs when needed.
SimSlim is experimental: an unverified runtime/profile/build combination needs
its explicit acknowledgement. Ordinary simulator input and captures do not
need host Accessibility, camera, microphone, or Screen Recording grants.

## Failures and investigations

Open **Lanes → Failures** for persistent Metro and simulator diagnostics. Install
and sign in to Codex CLI with ChatGPT or Claude Code with Claude.ai to use the
**Investigate** and **Fix** buttons with your subscription. See
[failure history](FAILURE_HISTORY.md) for retention and handoff behavior.

## Prove two independent lanes

The 0.2.1 preview predates worktree settings and read-only lane status.
Use version 0.3.0 or later and its bundled CLI for the workflow below. Confirm
`result.laneFeatures` in `rndevtools doctor`. See the
[lane setup guide](../apps/desktop/README.md#app-configuration-for-lanes)
for dynamic Expo projects and sharing a Simulator with an embedded viewer.

Create two git worktrees on different branches before starting either backend.
Install dependencies in each. Pass each app directory (the directory containing
`app.json`), including its workspace subdirectory in a monorepo.

```sh
rndevtools lane --operation up --worktree /absolute/lane-a/app --backend required --slim rndevtools-development
rndevtools lane --operation up --worktree /absolute/lane-b/app --backend required --slim rndevtools-development
rndevtools lane --operation ls
rndevtools supabase --operation ls
```

Without `--udid`, a new lane chooses a free, shut-down Simulator, preferring
iPhones. If none is available, settle
the returned device request in the desktop and poll `rndevtools lane --operation ls`. If a result
contains a `jobId`, wait for that job; a timeout is an observation deadline, not
proof that the background work stopped. A first Supabase start downloads and
initializes services and can take several minutes.

When no matching dev client is installed, keep the lane and inspect the native
plan for its assigned device:

```sh
rndevtools native --operation plan --worktree /absolute/lane-a/app --udid DEVICE_UDID
```

Resolve any bundle mismatch first. An `unknown` cache result calls for checking
the provider settings. Install a verified hit with `native --operation install`.
For a confirmed miss requiring an authorized build, reserve the requested
lane with `--launch=false` and run the
two commands the plan gives once the lane's Metro is ready, exactly as it
quotes them. The build, `npx expo run:ios --device DEVICE_UDID --no-bundler`,
runs once and names no port: Expo CLI refuses `--port` with `--no-bundler`,
and it opens the app it installs against port 8081. Then the launch reopens
the app with the lane's Metro. For a lane whose `app.json` declared both a
`scheme` and an `ios.bundleIdentifier` when it started, the plan quotes
`rndevtools lane --operation launch --lane-id LANE_ID --restart`, which starts
the app fresh with the lane's Metro alone. It gives `--restart` only to a lane
with a bundle identifier, and for one without says how to quit the app before
the launch. For a lane without a scheme, the launch also carries the dev
client's full URL,
`--url '<scheme>://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A<port>&disableOnboarding=1&disableAutoLaunch=1'`
with the lane's Metro port, filled in from the project's Expo config when it
names a scheme. A matching bundle ID only proves that an
app is installed, not that its native fingerprint is current. An explicit
cached install refreshes that binary. RN Devtools owns Metro.

Check all of the following before calling the Mac qualified:

- Different simulator UDIDs and Metro ports/PIDs, with both apps connected.
- Different Supabase stack IDs and API/database ports.
- A record written through app A appears in A and is absent from B, and vice
  versa. Separate local stacks use shared default signing keys unless per-stack
  keys are enabled; data isolation alone does not prove JWT signing isolation.
- Relaunch each app, repeat both `rndevtools lane --operation up --worktree …`
  commands above, and restart the desktop. The same lanes should recover with
  their own Metro and backend. Observe jobs until terminal.
- Restore and reapply SimSlim on a test device, then check app input, captures,
  and database access again. Retain the restore checkpoint.
- An unrelated agent is refused access to a device held by another session.

For a simulator that stops responding, recover only the device your session
already holds with `rndevtools simulator --operation shutdown --udid DEVICE_UDID`,
then `--operation boot` for the same UDID. Follow each returned pending job with
`rndevtools wait --condition job --job-id JOB_ID` before proceeding. Relaunch
its lane and repeat input, capture, and database checks. The existing plural
`simulators` command remains read-only; reload the agent client to discover the
separate lifecycle tool and check its permission policy.

For Codex clients that omit their thread identity over MCP, use the CLI from
the chat's shell for explicit `CODEX_THREAD_ID` attribution. Never put one chat's
thread ID into the global MCP registration.

At the end of a disposable test, stop only its lanes and release their holds.
Do not stop other agents' Metros or databases, delete simulator data, or erase
Supabase stacks to clear a setup error. The error's `recovery` field identifies
the next supported action.
