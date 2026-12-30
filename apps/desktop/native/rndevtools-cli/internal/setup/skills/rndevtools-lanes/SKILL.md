---
name: rndevtools-lanes
description: >
  Use RN Devtools for Android emulators and iOS Simulators on this Mac. Use the
  android tool for AVDs, APK installation, Expo launches and gestures. Use iOS
  lanes for running a React Native branch on its own Simulator and Metro port,
  taking screenshots, tapping, swiping, typing, pressing home or lock,
  checking which Simulators exist and which agents hold them, launching or
  deep-linking the dev client, finding out whether the
  native build is installed or cached, and cleaning up. Trigger on requests
  like "run this branch", "open the simulator", "screenshot the simulator",
  "tap X on the device", "start the app for my worktree", "restart the app",
  "pick a free simulator", or "fix a Metro port collision". Never drive a
  Simulator with xcrun simctl boot/shutdown/openurl/install/launch/terminate/io,
  idb or axe. Pair an embedded viewer with the exact UDID from lane status.
---

# RN Devtools lanes

> If an `rndevtools` MCP server is connected, its tools (`android`, `lane`, `simulators`,
> `capture`, `input`, …) are the same commands as the CLI below with the same
> arguments; prefer them, and read this skill for the workflow. The CLI remains
> the fallback when no MCP server is registered. On the command line an
> operation is always the `--operation` flag
> (`rndevtools lane --operation up --worktree "$PWD"`); the CLI rejects an
> operation written as a positional word. A command given
> any field flag never reads stdin, and neither does one complete without any,
> such as a bare `rndevtools simulators`, so an input that stays open cannot
> hang them. One that needs fields and is given none, such as a bare
> `rndevtools lane`, reads a JSON command from stdin unless that is a
> terminal: pass its flags instead.

## Android emulators

Use the `android` tool for Android. The `lane`, `native`, `simulator`, `input`,
and `capture` tools below target iOS. Keep one agent session per Android lane.
If your client provides no session ID, your MCP process owns the lane. Use
`down` before restarting MCP. After a restart, stop the old lane in the
desktop before recreating it. Chats without IDs that share one MCP server
also share its Android owner.

1. Run `rndevtools android --operation ls`. If no Android Virtual Device (AVD)
   is available, check Android Studio's Device Manager and SDK tools.
2. Check the app's Android package and scheme in
   `.rndevtools.json` under `lane.android`. Static Expo fallback values are
   `expo.android.package` and `expo.scheme` in `app.json`. For dynamic Expo
   apps supply the matching development client values explicitly.
3. Run `rndevtools android --operation up --worktree "$PWD"` from the app
   directory. Omit both selectors to pick a stopped AVD. For a device the
   user named, supply either `--avd` or the running emulator's exact `--serial`.
   Use `rndevtools android --operation status --worktree "$PWD"` to recover
   the serial without relaunching. Attach an external viewer only to that
   serial and use one input controller at a time. Set `SERIAL` to that serial.
4. If a dev client is missing, start with `--launch=false` and install a
   trusted APK with `rndevtools android --operation install --serial "$SERIAL" --apk "$APK"`.
   Then run `rndevtools android --operation launch --worktree "$PWD"`.
   Respect the project's build policy. This tool never builds an APK.
5. Use
   `rndevtools android --operation capture --serial "$SERIAL"` to check the
   screen, then `rndevtools android --operation input --serial "$SERIAL" --kind tap --x 0.5 --y 0.4`
   or choose `swipe`, `home`, or `back`. Tap and swipe use 0..1 ratios from
   the top left. Send `kind` and other flags without leading dashes to MCP.
6. Release your lane with `rndevtools android --operation down --worktree "$PWD"`.
   This stops its Metro and leaves the emulator running. Only shut down an
   idle emulator you started, using the exact serial. Avoid direct adb commands,
   port changes, or starting Metro yourself.

## iOS Simulators

A **lane** is one git worktree running on one Simulator, served by one Metro on
a port the desktop leased for it. Lanes are how several branches, and the agents
working on them, run side by side without fighting over port 8081 or a shared
Simulator. The RN Devtools desktop app owns every lane; this CLI talks to it over
a private local socket.

## iOS prerequisites

- RN Devtools is running on this Mac (`rndevtools doctor` succeeds).
- Pass the absolute **app directory** inside the git worktree, such as
  `apps/mobile` in a monorepo. Install its dependencies. For dynamic Expo
  configuration, run `rndevtools native --operation plan --worktree "$PWD"`
  from that directory first. This runs project code in a child process.
  Check `suggestedLaneConfig` against the project's development scripts and
  installed client. If the static identity is different, use `lane.ios`
  (`scheme` and `bundleIdentifier`) in `.rndevtools.json` beside the app config.
  Set `lane.envNames` to the required non-secret variable names. Their values
  come from this app's ignored `.env.local`. Never copy credentials or settings
  from another checkout. Preserve the project's build and backend policy.
  Older desktops without `doctor` → `laneFeatures.worktreeConfig` may ignore
  these settings. Use a desktop with worktree support before retrying.
  Without an override, the lane reads its scheme from the static Expo config.
  A lane reads it when it starts and keeps what it read: one started without
  a scheme opens its dev client only through
  `rndevtools lane --operation launch --lane-id <laneId> --url <full launch URL>`
  (`lane --operation up` takes no URL), and a scheme declared later counts
  only for a new lane. The error's `recovery` gives both commands.
- The Expo development client is **already installed** on the Simulator. Lanes
  never trigger a native build. If `rndevtools apps --udid <UDID>` does not list
  the app, follow
  `rndevtools native --operation plan --worktree "$PWD" --udid <UDID>` (below):
  reserve a lane first, then use its cached install or its build command, and
  restart the app on the lane after a build.

## Rules

- **One lane per worktree, one Simulator per lane.** Lane creation fails rather
  than stealing a worktree, a Simulator, or a port another lane holds. If
  `lane --operation up` is refused, read the error: it names the owning lane.
  Do not work around it by killing processes.
- **Never pick ports by hand, and never start Metro yourself.** The desktop
  leases ports from the environment's range (`development` 8100–8199 by
  default). Do not run `expo start`, a bare `npx expo` (Expo CLI's default
  command is start, so `npx expo --port 8082` starts Metro too),
  `react-native start`, `expo run:ios` without `--no-bundler`, or a package
  script that runs one of those (`npm start`, `yarn ios`): each starts its
  own Metro.
- **Never start Supabase by hand for a lane.** When the user has turned on
  local Supabase in RN Devtools and the worktree's `supabase/config.toml`
  sets `[experimental] stack = true`, `lane --operation up` starts the
  worktree's own stack and hands Metro its URL and publishable key. Do not run
  `supabase start` or `stop` yourself, and never write keys into `.env`
  files. The `rndevtools-supabase` skill covers database work.
- **Always address Simulators by exact UDID.** Never use `booted`; with several
  Simulators running, `simctl` picks one at random. The UDID you get back from
  `lane --operation up` is the one to pass to every later `rndevtools` call.
- **Stop only the lanes you started.** `lane --operation down` stops the lane's
  Metro and frees the Simulator, which shuts down 30 s later unless something
  uses or holds it first.
- **Attribution is automatic.** The CLI forwards `CLAUDE_CODE_SESSION_ID` or
  `CODEX_THREAD_ID` on every request, so each Simulator you touch is shown with
  your session in the desktop's Agents view for 30 minutes. Other agents can
  export `RNDEVTOOLS_AGENT_SESSION_ID`.
- **A Simulator is free or held.** It is held while a lane runs on it or a
  session has claimed it, and only the holder may boot it, send it input,
  install on it, slim it, or stop it. The desktop enforces this:
  `lane --operation up`, `launch`, and `down`, `input`,
  `native --operation install`, slimming,
  `recipe --operation run`, and cancelling its jobs or recordings on a device
  another session holds fail with `device_held`, naming the holder, except
  for a recording you started yourself: starting one needs no hold, and
  `record --operation stop` or `jobs --operation cancel` always works on it,
  whoever holds the device by then. `act` and `network` are not gated, so a
  hold does not keep another session out of the app itself.
  `rndevtools agents` lists every hold (`holds`: device, holder, via
  `lane` or `claim`, whether the holder is still alive) and the live sessions,
  so pick a device with no hold. Make your own hold explicit for work that is
  not a lane:

  ```bash
  rndevtools claim --udid <UDID> --note "reviewing the checkout flow"
  rndevtools release --udid <UDID>      # that one device
  rndevtools release --all              # everything this session holds: lanes stopped, claims dropped
  ```

  A Claude hold with a confirmed dead session is released after 10 minutes.
  Codex’s recent-thread list is not a process-liveness signal, and RN
  Devtools cannot see the end of a session known only by
  `RNDEVTOOLS_AGENT_SESSION_ID`. Such a session keeps its databases until
  explicit release, and its lanes and claims until a day passes with no
  sign of it: no RN Devtools call, and no Codex thread update. A lane
  started from the desktop ends an hour after its Metro stops.
  Supported session-end hooks release at once. A Claude session that an
  application runs through the Agent SDK pauses between turns instead: its
  lane stays up for the user to look at, and everything it holds is released
  if it does not resume within an hour. Run `release --all` when the
  task is finished unless the user wants the lanes left running.
- **An unused Simulator shuts down and stays yours.** By default RN Devtools
  warns after 30 idle minutes and shuts it down five minutes later. Your lane or
  claim and its Metro stay. `rndevtools simulators` gives the time the user
  set (`idleShutdown`) and when a device is due (`shutdownAt`). The idle
  timer still runs during background previews and while Metro, a connected
  app or a hold sits idle. For a passive preview use `capture --udid <UDID> --wake=false`.
  RN Devtools can miss taps from another tool. During a long run with one,
  repeat `rndevtools claim --udid <UDID>` every 20 minutes. Only the user can
  keep a Simulator awake.

  A command that needs the Simulator starts it again and reopens the lane's app at
  its **first screen**. `capture`, `apps` and `record` then run, and their
  `next` says so. `input`, `screen`, `elements`, `act`, `wait`, `network` and
  `recipe` fail with `simulator_restarted` instead, because the screen they
  were meant for is gone: capture, find your place again, then go on. A recipe
  that can start while the Simulator is off, such as one that boots it, runs.
  `simulator_starting` means it is still booting: retry in about 30 s.
- **Use a single controller for each task.** Codex, Claude Code, T3 Code
  and other embedded viewers can share a lane if they can attach by UDID.
  Use `rndevtools lane --operation status --worktree "$PWD"` to find the
  exact `simulatorUdid` without relaunching or taking a hold. Keep Metro,
  app launch, install, boot and shutdown in RN Devtools. Only the owner
  should send input, through one controller at a time. Other clients do
  not enforce RN Devtools holds. Give a viewer that insists on managing
  its own device or packager a separate Simulator and port.
  `metro: ready` only confirms the packager. `appConnection: connected`
  means a single online broker session matches the UDID and bundle.
  For `unconfirmed` or `ambiguous`, check `doctor` and the actual screen.
  An app without the diagnostics integration can run without a session.
- **You may slim the devices you hold.** `rndevtools slimming --operation
  apply|undo|restore --udids <UDID>[,...] [--profile-id <id>]` applies a SimSlim
  profile, reverts the last managed change, or restores every managed service.
  It works only while the user has enabled SimSlim in RN Devtools, only on
  devices that are free or yours (`device_held` otherwise), and only on
  runtime/profile combinations SimSlim has verified or the user approved once;
  the error names which gate refused. Applying reboots the device, so prefer
  `rndevtools lane --operation up --worktree "$PWD" --slim <profileId>` for
  the device a lane is about to use.

## Recover a Simulator you already hold

If a launch is blocked by a Simulator that stopped responding, use its exact
UDID from your existing claim or lane. Shutdown preserves the lane, Metro,
local backend, and Simulator data. Follow each pending job before moving on.

```bash
rndevtools simulator --operation shutdown --udid <UDID>
rndevtools wait --condition job --job-id <jobId>  # if shutdown is pending
rndevtools simulator --operation boot --udid <UDID>
rndevtools wait --condition job --job-id <jobId>  # if boot is pending
rndevtools lane --operation launch --lane-id <laneId>
```

`simulators` lists devices; `simulator` takes both flags. Both lifecycle
operations require an exact owning session identity. If MCP reports a shared
identity, run the CLI from the native agent session that owns the lane or
claim.

## Start a worktree on a Simulator

```bash
rndevtools doctor                                     # 1. desktop reachable?
rndevtools lane --operation ls                        # 2. see existing lanes and worktrees
rndevtools lane --operation up --worktree "$PWD"      # 3. RN Devtools picks a free Simulator
```

Leave `--udid` out unless the user named a device or wants to share one
with an embedded viewer. A new lane selects a free shut-down device, the
first in the order the user set in RN Devtools › Settings, because
a booted Simulator nobody holds can still be one a person is using. For
an intended device, check `rndevtools agents` for holds, then pass the
exact `--udid <UDID>`. A first dev-client launch can restart the app.
Use `--backend off` when the worktree should not start a local backend.

When nothing is free the result has `completed: true`, no `lane`, a
`deviceRequest` with its `id`, its `status` and the reason (`message`), and
a `next` that names the poll; RN Devtools asks the user to start your lane
on an existing Simulator or a new clone (you cannot create Simulators).
Tell the user, then poll `rndevtools lane --operation ls` every ~10 s: the
entry in `deviceRequests` with your `id` ends `fulfilled` with a `laneId`,
or `dismissed`. A `fulfilled` request whose lane did not launch says so in
its `message` (`Started lane <laneId> on <UDID>, but its launch failed: …`),
which gives the command that launches it again once the cause is fixed,
usually `rndevtools lane --operation up --worktree "$PWD"`; read it before
driving the app. Do not retry `lane --operation up` in a loop while the
request is pending; a retry replaces the request and resets the user's
card.

`--worktree` is wherever you are working: a checkout root, or the app's
directory inside a monorepo checkout. The lane is keyed on the containing git
worktree and runs Metro from the directory you gave (`lane.appPath` when it
differs from `lane.worktreePath`). Two apps in one checkout can each have a
lane; one app cannot have two.

`lane --operation up` boots the Simulator if needed, starts Metro on the
leased port, waits up to 15 s for `/status`, and deep-links the dev client
with the SDK 57 launch form
(`<scheme>://expo-development-client/?url=http://127.0.0.1:<port>`). Before
the lane's first dev-client launch it terminates any running copy of the app
on that Simulator, so the app starts fresh with only this lane's Metro. It
names the app by the bundle identifier the worktree declared when the lane
started (`lane.ios` in `.rndevtools.json`, else `ios.bundleIdentifier` in
`app.json`); without one, or when the Simulator cannot terminate the app, the
launch goes ahead, and the result's `warnings` and the lane's log say so. A
launch held back until the lane's local backend is ready (`lane.backend`
`starting`) opens after `lane --operation up` has returned, so then only the
lane's log says so (`rndevtools lane --operation log --lane-id <laneId>`). The
result includes `lane.id`, `lane.port`, `lane.simulatorUdid`, and `lane.metro`
(`starting` | `ready` | `stopped`). Pass `--launch=false` to lease and start
Metro without opening the app.

Running `lane --operation up` again for the same worktree is safe: it returns
the app's existing lane (on whatever Simulator it has, when you omit
`--udid`), restarts Metro on the lane's port if it died, and relaunches. Once
the lane's dev client has opened, a relaunch leaves the running app as it is;
add `--restart` to start it fresh (see [Restart the app](#restart-the-app)). A
lane whose dev client has not opened yet (one started with `--launch=false`,
or whose launches failed or only opened a deep link) still terminates the app
at its first dev-client launch, from whichever of `up` or `launch` opens it.
Naming a *different* Simulator for an app that already has a lane, or a
Simulator that carries another app's lane, is a conflict; use
`lane --operation ls` to see which.

Add `--slim <profileId>` (ids come from `rndevtools slimming --operation
status`, e.g. `rndevtools-development`) to trim the Simulator's background
services before Metro starts. The desktop applies it in the lane's own
sequence (boot, slim, Metro, launch) when SimSlim is enabled in RN Devtools,
the device's runtime/profile combination is verified or approved, and the
device is free or yours. `lane.slim` in the result says `applied` (with the
SimSlim `jobId`), `skipped` with the reason (SimSlim is off, the build is
unsigned, the device is held by another session, the combination needs the
user's one-time approval), or `failed`. An unknown profile id fails the whole
`lane --operation up` before anything boots. Slimming persists across reboots
on iOS 26, so a device slimmed once stays slim for later lanes until a macOS
update clears it: a device's `lostProfileId` in the slimming status names the
profile to apply again.

`--backend auto|off|required` decides this worktree's local Supabase.
`auto`, the default for the `development` environment, starts the worktree's
own stack when RN Devtools manages its Supabase project, and never fails the
lane over the stack; `required` fails the lane when the stack cannot start;
`off` skips it.
`lane.backend` in the result says `ready`, `starting` (the app launches once
the stack is ready), `skipped`, `shadowed` (the app's own `.env` files
override the injected URL), `refused`, or `failed`, with the reason. A
`starting` backend usually carries a `jobId`: wait for it with
`rndevtools wait --condition job --job-id <jobId>`. A start queued behind RN
Devtools' own automatic start has none: wait a few seconds, then call
`lane --operation up` again, which is idempotent, as for
`supabase --operation up`. Create your git branch before
`lane --operation up`: each branch gets its own database.

An app can hand its own variables to the lane's Metro. `.rndevtools.json` in
the app directory lists their names in `lane.envNames` (1 to 32 names such as
`EXPO_PUBLIC_API_URL`), and every Metro start, RN Devtools' own restarts
included, reads those names, and no others, from the app's `.env.local`. RN
Devtools never stores or echoes the values. Expo's development bundle reads
`EXPO_PUBLIC_*` from the app's `.env` files itself, so their values are the
ones the app sees. A listed name the local backend sets stays the app's:
under `auto` the lane gets nothing from the backend, and `lane.backend` says
`skipped` with reason `dotenv-shadowed`; a `--backend required` start is
refused. When the app comes to list such a name while its lane runs, the
next `lane --operation up` or Metro restart restarts Metro without the
backend's values; a `required` lane's Metro stops instead, and its
`lane --operation up` is refused. When a listed name or the file cannot be
used, `lane --operation up` fails, normally before the Simulator boots, with
an error that says what to change. The app's `.env` files hold the user's
values: never edit, copy, or replace one, whatever an error says, and never
take a name out of `lane.envNames` the app may need without asking the user.
When the local backend sets a name the app lists, switch the lane's
`--backend` or drop the name from `lane.envNames` only on the user's word.
An error about a lane can start with `Lane <id> did not start:` or
`Lane <id> did not launch:`, and a note in the `next` of
`supabase --operation up` with `Lane <id>'s Metro did not restart:`. Look
for a row that fits the text after such a prefix; not every text has one.
The row for `The lane requires its local backend` also fits a lane's
`backend.reasonText` that starts with it.

| Error starts with | Do |
| --- | --- |
| `.rndevtools.json lane.envNames lists <NAME>, which ...` | The name can never reach the lane's Metro from `.env.local`: RN Devtools sets it or keeps it out of every lane's Metro, Expo, Expo CLI or Node never take it from an `.env` file, it names a credential, or the lane's environment sets it. Tell the user, and remove it from `lane.envNames` once they agree. For a name the local backend sets (a `--backend required` lane), the user chose the local backend, and the app's own value may point at a hosted project: ask the user whether to start the lane with `--backend auto` or `--backend off`, which keeps the app's value, or to use the backend, which needs the name out of `lane.envNames` and its value out of the app's `.env` files. Switch the backend only on their word, take the name out of `lane.envNames` only once they agree, and leave the `.env` files to them. |
| `This lane requires its local backend` or `The lane requires its local backend` | The backend cannot serve the lane, for the reason the rest of the error gives. Where it names `lane.envNames`, the app sets that name itself: ask the user, as above, before you start the lane with `--backend auto` or `--backend off`. |
| `Populate the app worktree's .env.local` | The app directory has no `.env.local`. Ask the user for it, or where this worktree's copy comes from; never invent values. |
| `The app worktree's .env.local` | It is a symlink, not a regular file, larger than 256 KiB, or unreadable. Tell the user what the error says. Do not copy, move, replace, or edit the file yourself: it holds the user's values. |
| `App .env.local is missing lane variables` | Ask the user for each missing value, or whether the app still needs the name; remove it from `lane.envNames` only if they say it does not. Never invent a value or copy one from another file. A blank value counts as missing. |
| `Lane variable <NAME> ...` | Tell the user which variable to fix in `.env.local`: text of at most 1,024 characters, with no control character other than a tab or a line break, no secret key, and no URL with a password. Never echo the value. |
| `The app worktree's .rndevtools.json` or `Invalid .rndevtools.json` | Fix the file: a regular file of at most 16 KiB, not a symlink; names of 1 to 64 capital letters, digits and underscores that start with a letter; `lane.ios` with both `scheme` and `bundleIdentifier`. For a symlink or a file that cannot be read, tell the user. |

If the dev client is not installed on that Simulator, `lane --operation up`
fails with `<bundle id> is not installed on this Simulator` and leaves Metro
running. **Do not reach for `expo run:ios` first**: without `--no-bundler` it
starts its own Metro. Ask the desktop what the
worktree needs; it fingerprints the native inputs with the project's own Expo
tooling and checks the shared build cache, so ten worktrees of one native
shell build once:

```bash
rndevtools native --operation plan --worktree "$PWD" --udid <UDID>
```

The result carries `fingerprintHash`, `cache` (`hit` | `miss` | `unknown` | `no-provider`),
`installed`, and a one-line `recommendation` that starts with the verb to act
on. Fix identity mismatches before installing. An `unknown` cache is
inconclusive. Never request or run a build just because the device is empty
or the provider could not be checked. `installed` only means the bundle exists, not that its native fingerprint
matches, and it is left out when the Simulator is not booted or listing its apps
fails; the recommendation then ends by saying why. An explicit cached install
refreshes that binary. A build opens the app as soon as it installs it, even
with `--no-bundler`, against port 8081, so restart the app on the lane
afterward:

| `recommendation` starts with | Do |
| --- | --- |
| `install:` | `rndevtools native --operation install --worktree "$PWD" --udid <UDID>` puts the cached binary on the Simulator in seconds. |
| `build:` | The plan quotes the build only once the lane's Metro is ready. If it asks for a lane, start one with `rndevtools lane --operation up --worktree "$PWD" --launch=false`; if it says the lane's Metro is not ready, read `rndevtools lane --operation ls` and `rndevtools lane --operation log --worktree "$PWD"`; then call `rndevtools native --operation plan --worktree "$PWD" --udid <UDID>` again. Only if the project and user authorize a build, run it once as quoted: `npx expo run:ios --device <UDID> --no-bundler`, with `--configuration Release` only when that was asked for. Add no `--port`: Expo CLI refuses `--port` with `--no-bundler`. Never add `--configuration Debug` (Debug is already the default, and naming it starts Metro even with `--no-bundler`). Finish with the launch the plan quotes after the build, exactly as quoted: `rndevtools lane --operation launch --lane-id <laneId> --restart`, which reopens the app with the lane's Metro. A lane started without a bundle identifier (`lane.ios` in `.rndevtools.json`, else `ios.bundleIdentifier` in `app.json`) cannot restart the app, so for it the plan quotes the launch without `--restart` and says how to quit the app before it: `rndevtools simulator --operation shutdown --udid <UDID>`, then `rndevtools simulator --operation boot --udid <UDID>`, which keep the lane, its Metro and the Simulator's data; or declare one (`lane.ios` keeps a dev client's identity out of `app.json`) and replace the lane with `rndevtools lane --operation down --lane-id <laneId>` and `rndevtools lane --operation up --worktree "$PWD"`, whose first dev-client launch restarts the app; or ask the user to quit the app. For a lane started without a scheme, the launch carries `--url` with the dev client's full launch URL. The build cache stores the result for every other worktree with the same fingerprint. A first native build compiles CocoaPods and React Native and commonly takes 5–15 minutes; tell the user it is running rather than waiting silently, and do not restart it. If the user asked you not to build, report the exact command instead. |

Check the reported fingerprint and actual cache entry even for JavaScript-only
changes. After a cached install, launch the lane.

```bash
rndevtools lane --operation launch --worktree "$PWD"
```

If Metro does not become ready, the lease is kept so you can read the bundler
error:

```bash
rndevtools lane --operation log --worktree "$PWD"
```

Fix the actual Metro error, then relaunch:

```bash
rndevtools lane --operation launch --worktree "$PWD"
rndevtools lane --operation launch --worktree "$PWD" --restart             # start the app fresh
rndevtools lane --operation launch --worktree "$PWD" --url checkout/cart   # deep link via the lane scheme; app state kept
```

## Restart the app

`--restart` on `lane --operation up` (resuming an existing lane) or on
`lane --operation launch` terminates any running copy of the
lane's app (its bundle identifier) on the lane's Simulator before the dev
client opens, so the app starts fresh with only this lane's Metro. A lane does
this on its first dev-client launch without the flag, as far as it can (see
[Start a worktree on a Simulator](#start-a-worktree-on-a-simulator));
`--restart` asks for it, so a terminate that fails fails the launch, and it
needs the `ios.bundleIdentifier` the lane started with.

```bash
rndevtools lane --operation up --worktree "$PWD" --restart
rndevtools lane --operation launch --worktree "$PWD" --restart
```

Use it when the app last ran against another Metro (another lane, a build, or
one started by hand), when the JavaScript debugger opens the wrong app, or
whenever the app needs a clean start; never `xcrun simctl terminate` it. A
React Native dev client keeps an inspector connection to every Metro it was
pointed at for as long as it runs, so an app re-pointed to a new port stays
listed as a debug target on whatever Metro later takes the old port.
Terminating an app that is not running counts as success, and device holds
apply as they do to any `up` or `launch`.
`rndevtools lane --operation launch --worktree "$PWD" --url <path>` without
`--restart` never terminates the app: a deep link keeps its state, and it
leaves that first restart to the dev-client launch after it. A `--url` that
opens the dev client against the lane's own Metro
(`<scheme>://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A<port>…`,
as a lane started without a scheme opens it) is not a deep link: it is the
lane's dev-client launch, so the first one restarts the app as above.

## Drive the app that is running in the lane

Use the UDID from the lane for every call so your actions stay on your
Simulator:

```bash
rndevtools screen   --udid <UDID>
rndevtools elements --udid <UDID> --query "button"
rndevtools act      --udid <UDID> --tool routes --action-command navigate --action-payload '{"path":"/settings"}'
rndevtools wait     --udid <UDID> --condition network-idle
rndevtools capture  --udid <UDID> --name "after-checkout"
```

The connected app reports its own Simulator UDID, so `--udid` reaches both the
Simulator and the app session running inside it.

## Drive the Simulator itself

`rndevtools input` sends real touches and keys through the native host, the
same path Simulator.app uses, so it works on Springboard, system alerts, the
login screen, and the dev client before it has connected. Coordinates are
ratios of the screen (`0..1` from the top-left); divide a pixel position by the
screenshot's width and height to get them.

```bash
rndevtools input --udid <UDID> --kind tap --x 0.39 --y 0.92              # tap
rndevtools input --udid <UDID> --kind tap --x 0.5 --y 0.5 --hold-ms 700  # long press
rndevtools input --udid <UDID> --kind swipe --from-x 0.5 --from-y 0.85 --to-x 0.5 --to-y 0.3
rndevtools input --udid <UDID> --kind text --text "user@example.com"      # typed, never pasted
rndevtools input --udid <UDID> --kind key --usage 40                      # Return (HID usages: 40 Return, 42 Delete, 41 Escape, 43 Tab)
rndevtools input --udid <UDID> --kind button --button home                # home, lock, siri, volume-up, volume-down, apple-pay
```

Prefer `rndevtools act` for the app's own screens: it drives the connected
app's semantic actions and reports structured results. Use `input` when there
is no connected app to talk to, or for anything outside the app. After an
input, take a screenshot (`rndevtools capture`) or re-read `elements` to see
what changed; the result only says the Simulator acknowledged the gesture.

## Stop

```bash
rndevtools lane --operation down --worktree "$PWD"     # or --lane-id <lane.id>
rndevtools release --all                               # when the whole task is done
```

`lane --operation down` ends one lane and frees its Simulator and port.
`release --all` ends every lane this session owns, drops its claims, and
releases its local Supabase stacks (they stop in the background, data kept);
it is what the session-end hook runs when that client emits it. An idle Codex
chat is never proof of exit; explicitly release when finished unless the user
requests that the lanes remain running.

## Report

State the lane id, worktree and branch, Simulator name and UDID, environment,
Metro port and health, whether the Simulator was slim, and `lane.backend`'s
status when the worktree uses local Supabase. A healthy Metro or a
successful launch is not proof a feature works; include UI evidence from
`screen`, `elements`, or `capture`.
