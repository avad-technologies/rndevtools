# Changelog

## Desktop 0.4.0 preview

- By default, RN Devtools warns after 30 minutes of inactivity and shuts
  the Simulator down five minutes later. The lane, Metro and claim stay
  available. Keep a device awake for one hour or indefinitely. Settings shows
  when temporary holds expire and lets you end them early.
- Bulk shutdown skips held, busy and kept-awake devices and rechecks each
  queued shutdown before it runs.
- Wake a held Simulator with a capture and reopen the lane's app at its first
  screen. RN Devtools blocks input meant for the old screen during restart.
  Background screen previews and `capture --wake=false` leave the Simulator
  and its idle timer alone. MCP tools that can wake it now disclose that.
- Keep a lane when an app that runs Claude Code through the Agent SDK closes
  its process between replies. The session's lanes, claims and local Supabase
  stay held until it resumes, or for an hour, including across a desktop
  restart. Its Simulator still shuts down when idle.
- Search **Clean up** by name, runtime, UDID or paired device. Review disk
  estimates, sort by size and filter by 30, 60 or 90 days of inactivity.
  Suggestions exclude paired devices. Deletion requires confirmation and
  a fresh check of each device and its partner.
- **Protect from deletion** blocks both erase and delete in RN Devtools.
  Protect several devices at once and manage them in **Clean up → Protected**.
- Identify Simulators whose SimSlim profile has been undone and select them
  to reapply it. Set the pick order in Settings and choose **Automatic** when
  starting a lane to use that order.
- Fix switches for idle shutdown, lane launch, SimSlim, captures, recipe steps,
  app animations and local Supabase. The track and label both respond to
  clicks, and Space toggles the focused switch.

## Desktop 0.3.1 preview

- Return released Simulators to the pool. A Simulator whose last lane or
  claim ends shuts down 30 seconds later unless something uses or holds it
  first, and any other unheld booted Simulator shuts down after 30 minutes of
  inactivity (configurable in Settings, on by default). New lanes only pick
  shut-down devices, so released devices left booted used to be lost.
- End Codex and other non-Claude Simulator holds once a day passes with no
  sign of the session, instead of never. Each RN Devtools call, touch, claim
  or Codex thread update restarts the day, and the record survives restarts.
  Supabase stack holds still need an explicit release.
- End a lane started from the desktop an hour after its Metro stops.

## Desktop 0.3.0 preview

- Run Android emulators alongside iOS Simulators. The desktop, CLI and MCP
  can lease a stopped virtual device, install an APK, launch an Expo development
  client, send input, capture the screen and release the worktree.
- Keep Metro, devices and ownership separate across agent sessions. Inspect a
  lane with read-only status and attach an embedded viewer to the same device.
  Use one input controller at a time.
- Check worktree-specific Expo settings and the native cache before building.
  Reject conflicting environment settings and preserve the requested backend
  in recovery commands.
- Resume onboarding, navigate setup by keyboard, and retry failed checks.
  Inspect diagnostics at the minimum window size in either appearance.
- Install updates from the bottom of the sidebar. The app verifies the disk
  image, signature and Gatekeeper status before replacing the current copy.
  The original 0.2.1 preview needs a manual upgrade.
- Support native Supabase CLI 3.6.0, 3.5.0 and 2.121.0 without Docker. The
  integration remains opt-in. Use a TOML project for managed stacks.
- Update SimSlim to 0.16.0, Electron to 45.6.1 and the Expo example to SDK 58.

## 0.2.0 (unreleased)

### `@rndevtools/core`, `@rndevtools/react-native`

- **Breaking:** the image overlay no longer reads
  `EXPO_PUBLIC_IMAGE_OVERLAY_ORIGIN` or `EXPO_PUBLIC_SUPABASE_URL`. Pass the
  hosts it may download from to `configureImageOverlay({ allowedRemoteHosts })`
  instead; with none, remote images are refused.
- **Breaking:** the storage adapters' default ids are now `async-storage` and
  `secure-store`, not `example-async-storage` and `example-secure-store`.
  `createAsyncStorageDevtoolsAdapter` and `createSecureStoreDevtoolsAdapter`
  take `{ id, title, description }` options; pass `id` to keep an old one.
- **Breaking:** `withDevtoolsPruning` matches imports by the file they resolve
  to, so the alias, the relative path `babel-plugin-module-resolver` rewrites
  it to, an explicit extension and an `/index` import all get the stub.
  Previously an app using that plugin kept devtools reachable in release
  bundles. A `path` or stub that names no file, or an alias entry without
  `path`, now fails the config load, so configs that relied on alias-only
  matching must add `path`.
- **Breaking:** `withDevtoolsPruning` prunes every release bundle, meaning
  every bundle Metro builds with `dev: false`, by default. It reads Metro's own
  `dev` flag rather than an app variable, so a release build that never sets
  one, such as `expo run:ios --configuration Release` or an EAS profile
  without it, no longer ships devtools. `enabled: false` no longer turns
  pruning off, `enabled: true` still prunes development bundles too, and
  `keepInReleaseBundles: true` is the only way to keep devtools in a release
  bundle. Both options must be booleans, and `projectRoot` and `replace` are
  validated on every config load, development included.
- While pruning, an import that resolves into an `@rndevtools/*` package
  without going through a `replace` entry fails the build, naming the import
  and the module that made it, instead of adding the package to the bundle.
- **Breaking:** `verifyPrunedBundle(root, markers)` checks `markers` in
  addition to the default markers instead of replacing them, so a caller that
  passed its own shorter list now also fails on any default marker.
- Support Expo SDK 56 / React Native 0.85 hosts alongside SDK 57 / 0.86.
  Peer ranges are now `expo >=56 <58`, `react-native >=0.85 <0.87`,
  `react-native-worklets >=0.8 <1`, and `@expo/ui >=56 <58`.
- `@rndevtools/react-native/build-cache` is an Expo build cache provider that
  shares native builds between git worktrees, keyed by Expo's native
  fingerprint and the host toolchain (CPU architecture and, for iOS, the Xcode
  version). It claims its lock atomically, lets only one waiter take over an
  abandoned lock, and never replaces a stored binary with a later upload.
- `simulatorUdidFromPath` reads the Simulator's UDID from a path inside the
  app's container, so a host can report `simulatorUdid` and the desktop can
  link the session to its Simulator and lane. It returns `undefined` outside
  an iOS Simulator.
- The desktop client runs only the actions the device advertises, addressed to
  its own `deviceId`. It paces its frames under the broker's limit, trims a
  collection over the desktop's row limit to its newest rows, and backs off
  after repeated broker policy closes. A new `actionTimeoutMs` option bounds
  each host action, and `runAction` receives an `AbortSignal` that aborts when
  the client stops waiting.
- While an owner source is bound, an authorization grant applies only when it
  names that source's live owner. A source that cannot be subscribed to
  revokes authorization and refuses grants until a working one is bound.
- `rndevtools-verify-bundle` fails when it finds no bundle file, instead of
  passing an empty or mistyped directory. It also scans `.bundle`,
  `.jsbundle`, `.mjs` and `.cjs` files, accepts a single bundle file, and
  prints how many files it checked.
- The verifier's default markers now detect the desktop client
  (`@rndevtools/react-native/desktop`), `@rndevtools/react-native/authorization`,
  `@rndevtools/react-native/adapters/storage`, the desktop protocol, the images
  panel, the image overlay, and `@rndevtools/core/redact`, `/serialize` and
  `/plugins/network-presentation` in production bundles.
  `@rndevtools/core/format` is not detected when imported alone: its formatters
  hold no string specific enough to look for.
- New `@rndevtools/core/plugins/image-overlay` entry point (the plugins barrel
  still re-exports it). `@rndevtools/react-native`'s image overlay, and so its
  package root, no longer loads the core plugins barrel.
- `setDevtoolsAuthorization` called with `undefined` or `null` now revokes
  before it throws a `TypeError`; it used to throw and leave the previous grant
  in force.
- `createAsyncStorageDevtoolsAdapter` and `createSecureStoreDevtoolsAdapter`
  throw a `TypeError` when given no store, instead of returning an adapter
  whose every read fails.
- `rndevtools-verify-bundle --forbid-loopback-urls` and
  `--preset supabase-local` fail a release bundle that still carries a
  loopback URL or a local Supabase key.
- `rndevtools-verify-bundle` runs when invoked through a package manager's
  `node_modules/.bin` symlink, including under `--preserve-symlinks-main`.
  Previously the main-module guard never matched and the command exited 0
  without scanning.
- The storage plugin redacts a value stored under a key whose name marks it
  sensitive (`refreshToken`, `session`, `email`…) as `[REDACTED]`; set
  `revealValues: true` on the adapter to show such values.
- Diagnostic redaction masks Supabase `sb_secret_` keys, passwords in
  connection URLs and compound secret names such as `SERVICE_ROLE_KEY`.
- Diagnostic sanitization summarizes typed arrays and DataViews as
  `{ type, byteLength }` instead of index-keyed objects, and reads only the
  entries it keeps, of a Map or a Set too. Of an error it reads only `name`,
  `message` and `stack`, and a String object counts as its text, where it
  listed a key per index. A symbol's description is redacted.
- Diagnostic sanitization hides the value of a Map entry whose key is a
  credential name, as it hides the value of such an object field; 0.1.x kept
  `new Map([['password', 'hunter2']])` in clear.
- Diagnostic sanitization bounds its work. It charges one projection for
  every value it visits, holes, accessors and values without text such as
  `undefined` included, for every key it lists, for every code unit it tests
  or redacts, and for every code unit of a key it copies again. Once 4 Mi code
  units are charged, each later string, object, symbol or bigint is stored as
  `[Value omitted: input limit]`, and each later key longer than 1 Ki code
  units as `[Key omitted: input limit]`. A string longer than 1 MiB and
  64 KiB is redacted through a bounded window, at most 2.32 Mi code units,
  and cut to that size, and a bigint of more than 1,024 digits is omitted
  instead of converted. 0.1.x visited an object that many paths share once
  per path, and redacted every string and converted every bigint whole, so
  its work grew with the value without limit. Listing the keys of one object
  still costs time in proportion to its size.
- `diagnosticErrorText` redacts the text of a thrown value through the same
  bounded window and keeps up to 1 MiB and 64 KiB of it, and gives
  `[Value omitted: input limit]` for a bigint of more than 1,024 digits.
  0.1.x redacted the whole text and converted every bigint, so its work grew
  with the value without limit.
- Diagnostic sanitization and the Console plugin redact the keys of a logged
  object with the rules they apply to its values, through the same bounded
  window, and cut them to 1 KiB. 0.1.x stored keys verbatim, so a map keyed by
  email addresses or connection URLs kept them in clear. Keys that redaction
  or the cut makes equal are numbered, as `[REDACTED EMAIL]` and
  `(2) [REDACTED EMAIL]`; the number leads, so that a second redaction does
  not read it as the value of a key that ends in `token:`. Whether a value is
  hidden still depends on its key as logged, so such a map keeps its values;
  a key longer than 64 Ki code units hides its value.
- `DevtoolsEventStore` normalizes the attributes of an event the same way. It
  keeps the first 64 attributes in the order it lists them, stores them in key
  order, and reads only their descriptors, where 0.1.x read every descriptor
  and sorted every key to keep the 64 that sorted first. It redacts each key
  through the bounded window and cuts it to 512 bytes, numbers keys that
  trimming, redaction or the cut makes equal, which 0.1.x dropped, and tests
  whether a value is hidden on its key as logged, where 0.1.x tested the
  redacted key and so hid the value of an attribute keyed by an email
  address. A key numbered without being redacted, as when trimming makes two
  keys equal, marks the event truncated, as dropping it did. Every text of an
  event is redacted through a bounded window, and the attributes of one event
  share a work budget of 2 Mi code units, after which strings are stored as
  `[Value omitted: input limit]` and keys longer than 512 code units as
  `[Key omitted: input limit]`.
- Email and JWT redaction run in linear time; on a long base64url or dotted
  run they took time quadratic in its length.
- Diagnostic redaction masks a quoted credential that ends right after a
  backslash or holds a backslash before a line break; both used to stay in
  clear.
- Diagnostic redaction matches a quoted value in steps of at most 1,024
  escapes, so its regexp stack stays bounded however long the value is;
  0.1.x threw a `RangeError` on a quoted value of 8 Mi code units.
- Redacting redacted text changes nothing: a value that is only a marker, an
  ellipsis that a cut appended, or both, is left as it is. So the `…` with
  which the Console plugin's windows end an attribute survives the
  serializer's second redaction, where `token=[REDACTED]…` became
  `token=[REDACTED]`. A `Bearer` value in an assignment is redacted as far as
  any other value; its tail after the token's characters used to be kept.
- Diagnostic redaction masks the password of a URL whose user is an email
  address, and a URL password that only starts like a marker, such as
  `[REDACTEDhunter2` or `[REDACTED]@hunter2` before the address; only a
  password that is exactly a marker is left as it is.
- Diagnostic redaction masks the credentials after any scheme word of an
  `Authorization` value in free text. They are one token with its `=`
  padding, as in `authorization: Basic …` or `Authorization: Token …`, or a
  list of parameters that runs to the end of the line, as Digest's and
  AWS4-HMAC-SHA256's do, when a comma, an `&` or the end of the line follows
  the value of a first `name=value`, after any spaces or tabs. That value is
  a token that starts with an ASCII letter, a digit or one of `_+/%.~-` and
  holds no white space, comma, `&`, `"` or `'`, a quoted string, raw or
  JSON-escaped, that holds at most 1,024 escapes, or a raw one that ends at
  its first quote, whatever backslashes it holds; after a JSON-escaped one,
  the quote that closes the JSON string ends the line too. 0.1.x masked only
  the scheme word of any scheme but `Bearer`, so the base64 of
  `user:password` stayed in clear.
- The Console plugin redacts a bounded window of each message, stack and
  attribute string instead of the whole value, so a multi-megabyte log no
  longer drops its event, and each text of an event outside its attributes
  costs at most 1.9 Mi code units of redaction however long it is, where
  0.1.x redacted every text whole. A secret of up to 64 Ki code units that a
  window edge cuts is never stored unredacted. A longer secret that both
  edges of a window pair cut can be stored in part, where 0.1.x redacted it.
  When redaction shortens the text so much that the largest window cannot
  fill the field's byte limit, the stored text stops early and is marked
  truncated.
- The attributes of one console event share a work budget of 2 Mi code
  units, charged for every value, hole and accessor read, values without text
  such as `undefined` included, for every key listed, for every code unit of
  a string or key tested or redacted, and for every code unit of a key copied
  again. Strings and objects past it are stored as
  `[Value omitted: input limit]`, and keys longer than 1 Ki code units past
  it as `[Key omitted: input limit]`. An object of more than 100 keys or an
  array of more than 50 entries now marks the attributes truncated; 0.1.x
  left the entries past those caps out silently. A long quoted attribute,
  nested or passed as the attributes, no longer drops the event. The plugin
  reads a String object as its text, and only the fields of an event, error
  and source location that it uses, where it read every descriptor.
- `createConsoleMethodSource` prints, but does not capture, a log made while
  one of its listeners is handling a log, instead of recursing until the
  stack overflows.

### Desktop app

- Restyled every panel and the shell to a Vercel/Supabase-inspired system:
  one brand accent for active/positive states, blue reserved for information,
  hairline borders, dense typography.
- Disabled actions now explain why (missing device capability, invalid input).
- Playwright end-to-end harness and per-panel specs against the demo device.
- A lane's first dev-client launch terminates a copy of the lane's app already
  running on its Simulator, named by the `ios.bundleIdentifier` in the
  worktree's static `app.json`, so the app starts fresh with the lane's Metro
  instead of staying registered as a debug target on another Metro. That copy
  loses its in-memory state. Without a bundle identifier, or when the
  Simulator cannot terminate the app, the launch goes ahead and the lane log
  says so. A deep link terminates nothing unless asked to restart; a launch
  with the dev client's own URL for the lane's Metro counts as its dev-client
  launch.
- Before a lane opens a URL in its own scheme, it approves that scheme for its
  app, by its bundle identifier, on the Simulator, so the iOS 26 "Open in"
  prompt no longer stalls the dev client. A failed approval appears in the
  Simulator job, lane log, and launch response.
- Stopping a lane waits up to 5 s for its Metro to exit, then sends SIGKILL
  once the PID is proven again to be the lane's Metro; a Metro that survives,
  or cannot be proven, keeps its lane. A second stop of a lane waits for the
  first. Quitting waits up to 24 s for the lane stops under way. A recorded
  Metro PID that now names another process leaves its lane stopped instead of
  failing every lane up and launch. Cancelling a queued lane operation keeps
  later requests behind the work already running for that app.
- Lane Metros, the native build plan, the `rndevtools` CLI runs for agent
  setup and its checks, the login shell asked for a PATH, and a failure
  handoff's login check no longer inherit the variables of an agent session
  the desktop was started from: `AI_AGENT`, `CLAUDECODE`,
  `DEBUG_CLAUDE_AGENT_SDK`, `RNDEVTOOLS_AGENT_SESSION_ID`, and every
  `CLAUDE_*` and `CODEX_*` variable (the login check keeps `CLAUDE_CONFIG_DIR`
  and `CODEX_HOME`, where the clients keep their logins). To strip more,
  start the desktop with `RNDEVTOOLS_CHILD_ENV_STRIP`: comma-separated names
  and `NAME_PREFIX*` patterns, at most 64 entries and 4,096 characters. A
  malformed list fails lane starts, Metro restarts, native plans, agent setup
  and failure handoffs before anything runs.
- Lane Metros no longer advertise over Bonjour (`EXPO_UNSTABLE_BONJOUR=0`).
- The native build plan gives the build as
  `npx expo run:ios --device <UDID> --no-bundler`, without the `--port` that
  Expo CLI refuses beside `--no-bundler`, then the lane launch that reopens
  the app with the lane's Metro: with `--restart` only for a lane that has a
  bundle identifier, and with the dev client's full URL for a lane without a
  URL scheme. It waits up to 15 s for a lane that is still starting, leaves
  `installed` out when the Simulator is not booted or its apps cannot be
  listed, and includes the build configuration in the cache hit's install
  command when it differs from Debug. Fingerprinting also works when the
  desktop starts with `DEBUG`.
- Agent discovery keeps running while every window is hidden, so a session
  that ended without its session-end hook still has its holds released.
- Failure text, native plan errors and local Supabase output (CLI messages
  and service log lines) are redacted however the terminal escape sequences
  and invisible characters they lose part or join a credential: the rules
  read the text without them, with a break at each, and as it came, and
  whatever any reading finds is hidden. So colored output no longer shields
  a token, not even one that a sequence glues to the word before it, and
  neither does a carriage return, a backspace, a zero-width character or a
  soft hyphen between a word, or `Bearer`, and a token, or between an
  Authorization parameter's name and its `=`, nor a stray ESC that takes a
  letter of a credential's name. A token that one of them splits is hidden
  whole. Supabase output lost them before it was redacted, which let a
  carriage return join a JWT to the word before it. The failure handoff's
  confirmation defaults to Cancel and lists the evidence it sends and to
  which vendor, and Codex fix mode asks before each edit
  (`--ask-for-approval untrusted`). Failure history no longer reports a
  Metro RN Devtools stopped on purpose as no longer running, records one
  whose PID came to name another process, and scans crash reports after
  startup, reusing the ones it already parsed.

### `rndevtools` CLI

- **Breaking:** field flags are the whole command. Given any of a command's
  field flags, `rndevtools` never reads standard input, so a caller that pipes
  part of a command and passes the rest as flags must add the new `--stdin`,
  which reads the piped JSON object beside the flags. A command complete
  without fields, `rndevtools simulators` included, reads standard input only
  with `--stdin`; one that needs fields and is given none still reads a JSON
  object from a standard input that is not a terminal. Previously every
  command with fields read a JSON object from a non-terminal standard input
  and merged its flags into it, so a pipe that was never closed hung it.
- `lane --operation up|launch --restart` (MCP `restart`) terminates the lane's
  app before the dev client or URL opens, so it starts fresh with the lane's
  Metro. It needs the `ios.bundleIdentifier` the lane started with, and a
  terminate that fails fails the launch.
- Lane `up` and `launch` results carry `warnings` when the lane's first launch
  could not restart the app, Simulator jobs carry `warnings` for best-effort
  steps they skipped, and a parked device request carries `restart`. A lane
  `up` or `launch` that the desktop stops at its 230 s deadline fails with the
  new code `timed_out` (exit 6) instead of `cancelled`. A launch that fails
  after its lane was stored names the lane, and its `recovery` gives the
  command that launches it again; a device request fulfilled with such a lane
  says so in its message, with that command.
- `rndevtools setup --no-doctor` skips the closing connection check and says
  so in the report. With Claude Code configured, `setup --project` writes a
  `CLAUDE.md` that imports `AGENTS.md` when the project has none, keeps an
  RN Devtools block in an existing one current, and leaves one that links
  outside the project alone.
- The PreToolUse hook also blocks an `expo` whose first operand is no
  subcommand (`npx expo`, `npx expo --port 8082`), `expo run:ios` without
  `--no-bundler` or with `--configuration Debug`, and a package script that
  runs one of those or a blocked `simctl` command (`npm start`, `yarn ios`,
  `pnpm ios`). Its reasons quote a script without control, format or
  invisible characters.
- `rndevtools agent-check` reports XcodeBuildMCP as a Simulator controller and
  a Codex `tool_timeout_sec` under 240 s, which its repair raises to 240. A
  repair names the file a link makes it write, and a project repair whose file
  resolves outside the project is refused. Repair history keeps the newest 32
  repairs per scope, and previews, repairs and undos delete expired previews
  and undone records; the check itself only reads. A bad operation, a missing
  id or a relative path exits 2 (`invalid_arguments`) instead of 7.
- The vendored go-toml sources are byte-anchored by SHA-256, as the SimSlim
  tree is, and the native build and Go check verify them first.
