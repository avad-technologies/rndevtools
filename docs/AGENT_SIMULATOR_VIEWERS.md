# Share an RN Devtools device with T3 Code, Claude Code or Codex

Let RN Devtools choose the device, hold it for one agent session, start Metro
and launch the app. Together these make up a **lane** for your app's worktree.
Open the **already running** device in the editor when you want to watch.
The agent uses RN Devtools MCP for input and inspection.

| Client | How to watch the lane | How the agent drives it |
| --- | --- | --- |
| T3 Code | Enable **Settings → Devices → Use devices**. In **right panel → Device**, use [**Show running lane**](#show-running-lane-in-a-custom-t3-frontend) if present. In stock T3, choose **Open** beside the running device. | Leave **Agents can use devices** off for this workflow. The underlying Codex or Claude Code session uses RN Devtools MCP. |
| Claude Code Desktop | In a local Code session, open **iOS Simulator**. Use the arrow beside **Attach simulator** to choose the running device. Select **Detach simulator** when done. | Use the same RN Devtools MCP registration as Claude Code CLI. You can decline access to Claude's separate simulator controls and still watch. |
| Codex | Use RN Devtools' live preview or request a capture in the conversation. If a client offers a device picker, match the running device before attaching. | Use RN Devtools MCP from the local Codex host. Keep automatic builds, installs and launches from other simulator tools off this lane. |

## Start from the app's worktree

For a new lane, ask the agent that will run the app.

> Use RN Devtools to run this app on a free iOS Simulator. Check the native
> plan first. Tell me the Simulator name, iOS version, UDID and Metro port
> so I can watch. Use RN Devtools for input, verify the screen after each
> change and keep the lane open until I'm done.

If the app is already running, a second chat can look it up without taking
control.

> Look up this app's RN Devtools lane with lane status, simulators and
> agents. Tell me which running row to open in the Device panel. Leave the
> app, Simulator and Metro as they are.

### Choose and verify the Simulator

1. In that chat, check `doctor` and `agents` through **RN Devtools**. Look for
   a distinct `you` identity. If the MCP tools are missing, check the
   [agent registration](AGENT_SETUP_CHECK.md#embedded-simulator-viewers)
   in the underlying client before adding another server. A shared `mcp-…`
   identity cannot separate two chats on one MCP process.
2. Use the absolute **app directory**, including its subdirectory in a
   monorepo. Read an existing lane with `lane` operation `status`. To start a
   new lane, follow the [lane workflow](../apps/desktop/README.md#share-a-simulator-with-an-embedded-viewer).
   Use `up` only to start or resume your own app. It can relaunch the app.
   If you see `device_held`, leave that session in control. To work in
   parallel, use a separate worktree and let RN Devtools pick a free device.
3. Match `simulatorUdid` to `udid` in `simulators` for the display name and
   runtime. Check `simulatorState: booted`. In T3, choose **Open** on the
   matching **Running** row. **Start** would boot a device. If a picker
   hides IDs, require a unique running match by name and runtime on that
   host and compare the screen. If it's ambiguous, stay in RN Devtools.
4. Verify a visible change. `metro: ready` only confirms the packager.
   `appConnection: connected` confirms a unique online app session matching
   the Simulator and bundle. Apps without the SDK can still be viewed and
   driven.
5. Pause agent input before tapping manually. Close or detach the viewer
   without powering off. When finished, have the owner run
   `rndevtools lane --operation down --lane-id LANE_ID` for its lane. For
   longer reviews, external taps may be invisible to RN Devtools' idle
   timer. See [Keep awake](../apps/desktop/README.md#managing-your-simulator-pool).

These commands look up an existing iOS lane from the app directory without
changing it.

```sh
rndevtools lane --operation status --worktree "$PWD"
rndevtools simulators
rndevtools agents
```

The CLI wraps these fields in `result`. MCP returns them directly.
If several apps share a checkout, use each app's directory or pass
`--lane-id LANE_ID` in place of `--worktree "$PWD"`.

### Drive the app from the owning session

Pass the lane's `simulatorUdid` as `udid` on each iOS call.

- **Connected app.** Read `screen` and `elements`, use `act` on the returned
  element ID and `wait` for the expected element or screen change. Re-read
  the result. This keeps the interaction independent of screen size.
- **System alert or missing app controls.** Use `capture`, then `input` with
  coordinates measured from the capture as fractions of its width and
  height. Check a fresh capture after the gesture. A successful tap only
  confirms delivery.
- **Watching only.** Use `lane` with `operation: status`. For a still image,
  use `capture` with `wake: false` to leave a sleeping device off and avoid
  resetting its idle timer.

## Android emulators

Use `rndevtools android --operation status --worktree "$PWD"`.
Require `connected: true` and use the running emulator's exact `device.serial`.
Recheck after a disconnect. A stopped AVD name cannot identify a running
instance. Use the [Android tool](../apps/desktop/README.md#android-emulators)
for input, capture and release.

If T3 reports incomplete discovery, check the warning's **Details**. A
running emulator can appear even when `avdmanager` cannot find Java to list
stopped devices. Check [T3's Android prerequisites](https://t3.codes/docs/devices#host-prerequisites)
on the machine hosting the Hub. On macOS, run these checks with the SDK
and environment used by the T3 service.

```sh
sdk="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
java -version
"$sdk/cmdline-tools/latest/bin/avdmanager" list avd
"${SERVE_EMU_FFMPEG:-ffmpeg}" -hide_banner -encoders | grep -w libx264
```

If that path is missing, install **Android SDK Command-line Tools (latest)**
in the SDK that contains the emulator and its system images. A second
`avdmanager` on the shell path can look in a different SDK. Make the JDK
available to the service even when it starts outside your interactive
shell. Choose **Refresh devices** and confirm the discovery warning clears.

For Android video, both the local T3 server and its Device Hub must find
an FFmpeg build with `libx264`. The server checks the encoder before it
opens an emulator. When only the Hub can find FFmpeg, the device can
appear as running while the viewer still reports an encoder error.

In a live Android 16 test, the view-only panel mirrored an RN Devtools
swipe. Releasing the lane disconnected the viewer and left the emulator
running. Stock Expo Device Hub 0.26.1 kept its encoder and capture
connection open after the last viewer disconnected.

To check for this issue, inspect the Hub's child processes and open
connections after closing the last viewer. Avoid polling the emulator's
`/health` endpoint because it starts capture. A local Hub patch that
closed idle capture sessions after five seconds released FFmpeg and the
capture connection on both **Detach** and lane release. A quick reconnect
preserved the capture session. This behavior depends on the Hub installed
on the host. Installing the custom frontend alone only changes the viewer.

## Why separate viewing and control?

The [T3 Device panel](https://t3.codes/docs/devices) can attach to a running
device. T3 configures its Hub per environment. To enable the viewer across
one machine's projects, select **All projects** and that machine, then
enable **Use devices**. The switch can be unavailable when an individual
project is selected. Check the machine's scope again when verifying the
setting. **All environments** can show a different default. Leave agent
access off in the setup wizard too. This disables T3's own `device_*` tools
while RN Devtools MCP stays available. T3's regular **Open** action still accepts manual input.
For a single-project workflow without changing Hub settings, request
captures or watch in RN Devtools.

With agent access enabled, T3's [agent instructions](https://github.com/pingdotgg/t3code/blob/e11712344df348a863ba36802bb6e60c33dac1ae/packages/provider-core/src/server/orchestrationInstructions.ts#L77-L86)
route launches and input through `agent-device`. It has its own
[sessions and device claims](https://agent-device.dev/docs/sessions).
An RN Devtools hold prevents another session from claiming the same
Simulator or sending native input through RN Devtools. It cannot block
another controller, manual taps or app-level commands such as `act`.
Use a separate worktree and device for independent automation.

[Claude's simulator pane](https://code.claude.com/docs/en/desktop-ios-simulator)
can boot a selected device, and its automatic selection uses Claude's own
session rules. [Local Claude Code clients share MCP configuration](https://code.claude.com/docs/en/desktop#shared-configuration).
[Local Codex clients also share MCP configuration](https://developers.openai.com/codex/mcp/).
OpenAI's [iOS debugging workflow](https://learn.chatgpt.com/use-cases/ios-simulator-bug-debugging)
uses XcodeBuildMCP, which can independently build, launch and drive an app.

## Check a handoff

Record the lane ID, UDID, Metro port, `lastLaunchedAt` and owner before
opening the viewer. In the Expo demo, have the owner tap the floating
launcher. Compare the **Developer Tools** sheet in a fresh RN Devtools
capture and the live viewer. Close the viewer tab and check the same fields
again. The device should still be booted.

In a live test with T3 Hub 0.26.1 and agent access off, a Codex session
sent a tap through RN Devtools MCP. The sheet appeared in both the capture
and the iOS panel. Closing the tab preserved the lane, owner, app session,
launch time, Metro process and port. The owning session then released
the lane.

If the screen shows a native runtime error, compare the installed client's
native dependencies with the worktree's build plan before debugging the
viewer. An installed bundle ID alone cannot verify the native build.

## Show running lane in a custom T3 frontend

**Show running lane** is an optional addition to a custom macOS T3 Code
frontend. Installing RN Devtools or updating T3 alone doesn't add this
button. The regular device picker above works without customization.

1. Start the app with RN Devtools and open a T3 thread in the same checkout.
   Select **right panel → Device → RN Devtools → Show running lane**.
2. Check the device name and Metro port under **View only**. Use RN Devtools
   for taps, typing and screenshots. The view has no keyboard, touch or
   power controls. T3's agent device access can stay off.
3. Choose **Detach** to close the viewer and leave the lane running.
   When the owning agent releases the lane, the visible viewer disconnects
   on its next check. Select the action again for a replacement lane.

The button reads RN Devtools' local lane records on the selected T3
environment. It uses the thread's worktree, falling back to its project
directory only for a checkout without a separate worktree. It requires a
single match and refreshes T3's device list. It ignores physical devices,
other device hosts and stopped devices. It rechecks the lease before
requesting [a device session with `boot: false`](https://github.com/pingdotgg/t3code/blob/54edf6af83e72fefa86c2977afdd762b9075101c/packages/contracts/src/device.ts#L346-L354)
and again before displaying video.

| Platform | RN Devtools record | Match on T3's local device host |
| --- | --- | --- |
| iOS | Ready Metro and `simulatorUdid` | Exact Simulator UDID, not the connected app's `deviceId` |
| Android | Emulator lease, serial and AVD | Exact running serial and AVD name |

An Android lease records the app directory, which can be a subdirectory of
the checkout. Its on-disk record does not include a live Metro health probe.
Check Android `status` for connectivity. For either platform, a store file
can lag after a crash or a failed write. Check the owning session in RN
Devtools before driving the app. A verified device alone cannot confirm
that the expected app is in the foreground.

If there are multiple matches, open a thread scoped to the app directory
or inspect the lanes in RN Devtools. If device discovery failed for the
target platform, refresh it before retrying. The action never falls back
to a similarly named device.

To check automatic disconnection, use a temporary lane that you own.
Select **Detach**, confirm the same Metro process and lane ID in RN
Devtools, then open **Show running lane** again. Release that lane through
RN Devtools while the viewer is visible. Within a few seconds the video
should disappear and T3 should show a disconnection notice. This also
works with the Simulator on its Home Screen.

### Installing and updating a customized viewer

Follow [T3's custom frontend guide](https://t3.codes/docs/custom-frontends).
Use a reviewed build of the modified T3 checkout matching your installed
desktop release. Select its folder containing `index.html` under
**View → Use Custom Frontend**. The desktop grants that folder and future
changes access to your connected environments, so use a private copy of a
reviewed build. **View → Restore Bundled Frontend** switches back without
changing your device settings or RN Devtools lanes.

### Watching a lane on another Mac

On each Mac hosting devices, enable **Use devices** for **All projects**
on that environment and leave **Agents can use devices** off. On each
desktop you watch from, select a matching build of the custom frontend.
Open the thread on the Mac running the lane. Its server reads its own
RN Devtools records and checks its own device inventory. Two Macs can
have the same checkout path, emulator serial and Metro port.

The custom build defaults to the desktop's local macOS environment.
Set `VITE_RN_DEVTOOLS_ENVIRONMENT_ID` at build time to one environment ID
or a comma-separated list of trusted IDs. A nonempty list replaces the
default, so include the local service if you also use it. The viewer
still requires file read and device operation permissions on the selected
environment. This setting does not link machines or grant permissions.

### After a T3 update

[T3 updates the desktop and its servers separately](https://t3.codes/docs/updating).
The desktop remembers its trusted folder, but the files there are still
your build. To pick up new desktop features, apply your viewer changes to
the matching T3 tag, build and test in a separate folder, then replace
the trusted build as a unit. Keep a working copy for rollback. Recheck
both platforms when RN Devtools changes its lane store format.

On the environment hosting the devices, verify **Use devices**, agent
access, Java and the encoder. Check the running Hub version separately.
T3 can replace its managed Hub files during an update or reinstall.
If you maintain a local cleanup fix, restrict it to tested Hub sources
and use the stock Hub when their contents change. This guide and the RN
Devtools installer make no changes to T3's launcher or shell settings.

For a live check, attach to an Android lane you own, detach and wait
past the cleanup interval. Confirm the encoder exits while the lane
stays connected. Reattach, release your test lane through RN Devtools
and confirm the viewer disconnects and the encoder exits again.
