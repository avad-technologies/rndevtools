<img src="apps/desktop/build/icon.png" alt="RN Devtools app icon" width="80" height="80" />

# RN Devtools

A desktop workspace for React Native diagnostics, iOS Simulators, Android emulators, and parallel development across git worktrees.

**[Download the macOS preview](https://github.com/avad-technologies/rndevtools/releases/download/desktop-v0.2.1/RN-Devtools-0.2.1-arm64.dmg)** · Apple silicon · Version 0.2.1

Signed and notarized. No HeroUI account or license is needed to run the app. [Release notes and checksums](https://github.com/avad-technologies/rndevtools/releases/tag/desktop-v0.2.1).

![RN Devtools Simulator fleet and worktree lanes](docs/images/simulator-fleet.png)

## Features

The 0.3.0 desktop adds Android and in-app updates. If you have the original
0.2.1 preview, install a new DMG manually to get the updater.

- **Android emulators.** Start a local virtual device, install a development APK, and control it from the desktop, CLI or MCP. Each worktree has its own emulator and Metro port.
- **Desktop updates.** Click **Update available** at the bottom left to verify and install a new release.
- **Parallel Simulator lanes.** Give each worktree its own Simulator and Metro port. Reuse native builds when fingerprints match.
- **Local Supabase per worktree.** Run Postgres, REST, Auth, Storage, Realtime, and Functions locally without Docker. Inspect services, logs, and migrations. This integration is alpha.
- **Connected app diagnostics.** Inspect network requests, console output, storage, React Query, Zustand, navigation, performance, environment, and components.
- **Simulator automation.** Control apps, deep links, and permissions; capture screenshots and recordings; run recipes through the desktop app, bundled CLI, or MCP.
- **Experimental SimSlim profiles.** Reduce background Simulator services with compatibility checks, verification, checkpoints, and undo.

![Local Supabase stacks and their Simulator lanes](docs/images/local-supabase.png)

![Connected app network inspector](docs/images/network-inspector.png)

## Install

Open the DMG, drag **RN Devtools** into **Applications**, and launch it.
On Apple silicon, Codex or Claude Code can install, upgrade, and configure RN Devtools
from a checkout with `bash scripts/setup-macos.sh`.
For first-run agent setup and a two-lane check on another Mac, follow the
[fresh Mac setup guide](docs/FRESH_MAC_SETUP.md).

| Feature | Requires |
| --- | --- |
| Desktop app | Apple silicon Mac with macOS 14 or later |
| iOS Simulator management | Xcode and an installed iOS Simulator runtime |
| [Android emulators](apps/desktop/README.md#android-emulators) | Android SDK Platform-Tools, Android Emulator and a local virtual device. Expo launches require a compatible development APK. |
| Worktree lanes | Git, Node.js, project dependencies, and a compatible Expo development build installed on each Simulator |
| Local Supabase | The project's pinned Supabase CLI with the native runtime |
| Connected diagnostics | An app using the [React Native host integration](packages/react-native/README.md) |

Local Supabase uses separate databases with shared default signing keys. Enable **per-stack keys** for JWT signing isolation. See the [Supabase setup guide](apps/desktop/README.md#local-supabase-per-worktree-alpha).

## Try the demo

The [Expo example](examples/expo-demo/README.md) includes diagnostic plugins, the desktop connection, native build caching, and a local Supabase project. Use Node.js 26.15.0, pnpm 12.27.0, and Xcode:

```sh
git clone https://github.com/avad-technologies/rndevtools.git
cd rndevtools
pnpm install
pnpm --dir examples/expo-demo exec expo run:ios
```

Open RN Devtools alongside the demo. To connect your own app, follow the [React Native integration guide](packages/react-native/README.md).

## Build the desktop app from source

Source builds use Node.js 26.15.0, pnpm 12.27.0, Go 1.27, and Xcode's Swift toolchain. **Desktop source builders need a [HeroUI Pro](https://heroui.pro/) license and `HEROUI_AUTH_TOKEN`.** The React Native packages and the demo do not.

```sh
pnpm install
pnpm --filter @rndevtools/desktop dev:simulator
```

On macOS, `dev:simulator` builds and opens a signed app from your checkout. Set up an Apple Development certificate in Xcode once. See the [desktop guide](apps/desktop/README.md#run-locally) for local development and the [release guide](docs/RELEASING.md) for distribution.

Package guides: [Core diagnostics](packages/core/README.md) · [React Native integration](packages/react-native/README.md).

## License and credits

[MIT](LICENSE). The Simulator helper includes [SimSlim](https://github.com/MobAI-App/simslim), also MIT. See [third-party notices](apps/desktop/THIRD_PARTY_NOTICES.md) and the helper's [provenance](apps/desktop/native/rndevtools-sim-helper/PROVENANCE.md).
