package mcp

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"

	"github.com/adalloul0928/rndevtools-cli/internal/command"
	"github.com/adalloul0928/rndevtools-cli/internal/protocol"
)

// toolOrder is the order tools are listed in: the ones an agent reaches for
// first come first, because clients that truncate show the head of the list.
var toolOrder = []protocol.Command{
	protocol.CommandLane,
	protocol.CommandSupabase,
	protocol.CommandAndroid,
	protocol.CommandSimulators,
	protocol.CommandSimulator,
	protocol.CommandCapture,
	protocol.CommandInput,
	protocol.CommandElements,
	protocol.CommandAct,
	protocol.CommandWait,
	protocol.CommandScreen,
	protocol.CommandNative,
	protocol.CommandAgents,
	protocol.CommandClaim,
	protocol.CommandRelease,
	protocol.CommandApps,
	protocol.CommandRecord,
	protocol.CommandNetwork,
	protocol.CommandRecipe,
	protocol.CommandJobs,
	protocol.CommandSlimming,
	protocol.CommandDoctor,
}

// requiredFields names the arguments a tool call cannot omit. The desktop
// validates everything again; this only lets a client refuse an obviously
// incomplete call before a round trip.
var requiredFields = map[protocol.Command][]string{
	protocol.CommandLane:      {"operation"},
	protocol.CommandSupabase:  {"operation"},
	protocol.CommandAndroid:   {"operation"},
	protocol.CommandSimulator: {"operation", "udid"},
	protocol.CommandApps:      {"udid"},
	protocol.CommandCapture:   {"udid"},
	protocol.CommandInput:     {"udid", "kind"},
	protocol.CommandRecord:    {"udid", "operation"},
	protocol.CommandNetwork:   {"operation"},
	protocol.CommandRecipe:    {"operation"},
	protocol.CommandJobs:      {"operation"},
	protocol.CommandSlimming:  {"operation"},
	protocol.CommandNative:    {"operation", "worktree"},
	protocol.CommandClaim:     {"udid"},
	protocol.CommandAct:       {"tool", "action-command"},
	protocol.CommandWait:      {"condition"},
}

type meta struct {
	title       string
	description string
	// Only tools that cannot change state or wake a Simulator qualify.
	// Setup uses this hint for Kiro's automatic grants.
	readOnly bool
}

// ReadOnlyTools names the tools whose every operation only observes, in list
// order: the ones a client may run without asking the user.
func ReadOnlyTools() []string {
	var names []string
	for _, kind := range toolOrder {
		if toolMeta[kind].readOnly {
			names = append(names, string(kind))
		}
	}
	return names
}

const wakeNote = " This can start a shut-down Simulator held by your session."

// toolMeta is the agent-facing text for each tool. These descriptions do the
// job a skill otherwise does: say when the tool applies, what to call first,
// and what the result means, in the words a model matches a task against.
var toolMeta = map[protocol.Command]meta{
	protocol.CommandLane: {
		title: "Run a worktree on its own Simulator",
		description: "Run an Expo app in an isolated iOS Simulator and Metro. Use status with worktree or lane-id for a read-only embedded viewer target and app connection check. " +
			"For dynamic apps check .rndevtools.json lane.envNames and lane.ios, then native (operation plan). " +
			"up takes the absolute app directory. Omit udid for a free shut-down device, or name the intended one; " +
			"when none is free the result has completed=true, no lane, and a deviceRequest for the user to settle in the app: poll " +
			"ls until it is fulfilled with a laneId, or dismissed; its message says if the launch failed, and how to retry). It boots the device, starts Metro, and opens the dev client; if it is " +
			"not installed, call the native tool (operation plan) before building. " +
			"up again for the same worktree returns its lane and relaunches. " +
			"A lane's first dev-client launch restarts the app (only with a bundle identifier from lane.ios or app.json; the result's " +
			"warnings say when it could not, or, for a launch held back for the local backend, only the lane's log); " +
			"pass restart to up or launch when another lane or a person started it. " +
			"A failed launch names the lane and the command that retries it. " +
			"\"down\" stops Metro and releases the port (lane-id). \"ls\" lists lanes. \"launch\" re-opens " +
			"the dev client or a deep link (lane-id, url, restart). \"log\" tails Metro (lane-id, max-characters). Optional slim requests a SimSlim profile. " +
			"Optional backend (auto, off, required): auto, the development default, also starts this " +
			"worktree's local Supabase and hands Metro its URL and publishable key, so never start Supabase by hand " +
			"for a lane; lane.backend reports ready, starting (the app launches once it is ready; wait (condition job) on its " +
			"jobId, or without one call up again in a few seconds), skipped, " +
			"shadowed (the app's .env files override that URL), refused, or failed, and why.",
	},
	protocol.CommandSupabase: {
		title: "Run this worktree's local Supabase",
		description: "Give a git worktree its own local Supabase (Postgres, REST, Auth, Storage, Realtime, Functions) on " +
			"127.0.0.1, run by RN Devtools so parallel agents never share a database or collide on ports. Use it " +
			"when the worktree has supabase/config.toml and you need its database, migrations, seed, a reset, logs, " +
			"or URLs. operation \"up\" (worktree: absolute path) creates or resumes the stack on the native runtime " +
			"and returns its status, API and database ports, the CLI to run from the worktree (cli.run, e.g. pnpm " +
			"exec supabase), and next steps; a lane on the worktree gets Metro restarted with the stack's URL and " +
			"publishable key. A first start downloads services once: if the result has a jobId, call wait " +
			"(condition job), and without one (the start is queued behind RN Devtools' own automatic start) call " +
			"up again in a few seconds. lane (operation up) already does this for its worktree; call up yourself only for database work " +
			"without a lane, after creating your git branch (each branch gets its own database). \"down\" releases " +
			"your hold (the stack stops once unused, data kept); \"ls\" lists every stack with lanes and holders; " +
			"\"status\" shows services; \"env\" returns the URLs and the publishable and anon keys (never secret keys " +
			"or the database URL; never write keys into .env files). \"reset\" drops the data and re-runs migrations " +
			"and seed (seed false skips it); \"log\" reads service logs; \"destroy\" only asks the user to delete a " +
			"database, and resetting a stack another session holds becomes a request too. Run database commands " +
			"with the worktree's own CLI and --local (migration up --local, db reset --local, gen types typescript " +
			"--local), and while RN Devtools manages the worktree never run supabase start, stop, stack, or local " +
			"commands by hand. If this tool answers supabase_disabled, supabase_unsupported, or cli_unverified, RN " +
			"Devtools is not managing the worktree: start it yourself from the worktree with the project's CLI and " +
			"start --runtime native (never without it). Never run supabase stop --all or stack destroy, and never " +
			"kill postgres.",
	},
	protocol.CommandAndroid: {
		title: "Manage Android Emulator Lanes",
		description: "Use ls to list Android Virtual Devices and emulator serials. Use up with the absolute Expo app worktree to start a separate Metro and open its installed dev client. " +
			"Omit avd and serial to pick a stopped AVD. To target a specific emulator, choose either avd or a running serial. If the client is missing, set launch=false, then use install with a trusted APK and launch separately. " +
			"Use status, launch, or down with the worktree or serial. Only the owning session may change an active lane. Without a session ID, use down before restarting MCP or stop the old lane in the desktop. Down stops its Metro and leaves the emulator running. " +
			"Boot takes an avd. Install, capture (PNG), input, and shutdown require an exact serial. For input use kind tap (x, y), swipe (from-x, from-y, to-x, to-y), back, or home. " +
			"Coordinates are 0..1 ratios from the top left. Shut down only an idle emulator you started. This tool never builds the app or targets physical devices.",
	},
	protocol.CommandSimulators: {
		title:       "List Simulators",
		description: "List iOS Simulators on this Mac with name, udid, runtime and state. Use agents to check holds and lane with operation status for the exact viewer target. A booted device may already be in use outside RN Devtools.",
		readOnly:    true,
	},
	protocol.CommandSimulator: {
		title: "Boot or Shut Down an Owned Simulator",
		description: "Boot or shut down one exact Simulator UDID already claimed by this agent session or assigned to its lane. " +
			"Shutdown preserves the lane, Metro, local backend, and Simulator data. Follow a returned jobId with wait. Shared MCP identities must use the CLI from the native session that owns the device.",
	},
	protocol.CommandCapture: {
		title:       "Screenshot a Simulator",
		description: "Take a Simulator screenshot and return it as an image you can look at, plus its file path. Use it to see the current screen before and after tapping or typing, or to verify a UI state. format png (default) or jpeg." + wakeNote,
	},
	protocol.CommandInput: {
		title: "Tap, swipe, type, or press a button on a Simulator",
		description: "Send real touches and keys to a booted Simulator through the same path Simulator.app uses, so it works on " +
			"Springboard, system alerts, the login screen, and apps that have not connected to RN Devtools. kind " +
			"tap (x, y), swipe (from-x, from-y, to-x, to-y), text (text, typed key by key; printable ASCII), key " +
			"(usage: USB HID keyboard usage, 40 Return, 42 Delete, 41 Escape, 43 Tab), or button (home, lock, " +
			"siri, volume-up, volume-down, apple-pay). Coordinates are 0..1 ratios of the screen from the " +
			"top-left: divide a pixel position by the screenshot's width and height. hold-ms 500+ makes a long " +
			"press. Prefer act for the connected app's own screens; use input for everything outside it. After an " +
			"input, capture a screenshot to see what changed.",
	},
	protocol.CommandElements: {
		title:       "Read the connected app's elements",
		description: "List the semantic elements (buttons, inputs, text) of the React Native app connected to RN Devtools on a Simulator, with ids you can pass to act. Needs the app running with RN Devtools enabled; for other apps or system UI use capture and input. Target with udid or device-id; optional query filters by text; limit caps results." + wakeNote,
	},
	protocol.CommandAct: {
		title:       "Act in the connected app",
		description: "Run an allowlisted action in the connected React Native app: tool \"components\" with action-command activate, focus, scroll, setText, highlight, waitForElement, or waitForScreenChange; tool \"routes\" with navigate; tool \"network\" with setProfile or clearProfile; tool \"performance\" with start or stop. action-payload carries the arguments as a JSON object (for example {\"elementId\": \"...\"} or {\"elementId\": \"...\", \"text\": \"...\"}). Read elements first to get ids. For taps outside the app's semantic layer use input.",
	},
	protocol.CommandWait: {
		title:       "Wait for the connected app",
		description: "Block until a condition holds in the connected app: condition element (element-id appears), screen-change (screen differs from screen-hash), job (job-id finishes), or network-idle (no requests for quiet-ms). timeout-ms caps the wait. Use it after act or lane (operation launch) instead of sleeping." + wakeNote,
	},
	protocol.CommandScreen: {
		title:       "Describe the connected app's screen",
		description: "Return the connected app's current route, a stable screen hash for wait screen-change, and a summary of what is on screen. Needs the app connected to RN Devtools; otherwise use capture." + wakeNote,
	},
	protocol.CommandNative: {
		title: "Plan or install the native app build",
		description: "operation \"plan\" fingerprints an Expo worktree's native code and reports whether a matching dev-client " +
			"build is cached or must be built, and whether the bundle exists on the Simulator (installed is left out when the Simulator's apps cannot be listed: " +
			"it is not booted, or the listing failed; the recommendation then says why). A bundle ID alone does not verify its native fingerprint. Follow " +
			"its recommendation. Resolve lane identity mismatches before install. An unknown cache is inconclusive. Follow project build approvals. The plan builds nothing and takes about two seconds, or up to 15 s longer when a build " +
			"is due and the worktree's lane is still starting. Call it when lane (operation up) reports the dev " +
			"client is missing, and before running expo run:ios yourself. operation \"install\" puts a cached " +
			"build on the Simulator (udid), refreshing an older copy of the same bundle. Reserve a lane first when asked (lane with operation up and launch=false). " +
			"The build command names no port, because Expo CLI refuses --port with --no-bundler, and the build opens the app against port 8081: " +
			"after it, call lane with operation launch, the lane-id, and restart, so the app starts with the lane's Metro; the recommendation leaves restart out for a lane started without a bundle identifier (.rndevtools.json lane.ios or app.json ios.bundleIdentifier), which cannot restart the app, " +
			"and gives a url for a lane started without a URL scheme. worktree is the absolute app directory; configuration Debug (default) " +
			"or Release. A first native build takes 5-15 minutes; tell the user it is running rather than waiting " +
			"silently, and do not restart it. If the user asked you not to build, report the command instead.",
		readOnly: false,
	},
	protocol.CommandAgents: {
		title:       "List agent sessions and their Simulators",
		description: "Show the coding-agent sessions RN Devtools knows about (Claude Code, Codex, others) and which Simulators each has claimed or recently driven. Check this before using a device another session may be working on.",
		readOnly:    true,
	},
	protocol.CommandClaim: {
		title:       "Claim a Simulator for this session",
		description: "Mark a Simulator as held by this agent session. A claim is a hold: claiming a device someone else holds fails with device_held, and while you hold it, other sessions' lane operations up, launch, and down, input, the native tool's installs, slimming, recipe runs, and job or recording cancels on it fail with device_held too, except that a session can always stop or cancel a recording it started itself. act and network are not gated: any session can still act in the app on a held device or change its network profile. note explains why; release when finished.",
	},
	protocol.CommandRelease: {
		title:       "Release a claimed Simulator",
		description: "Release a Simulator this session claimed (udid), or with all=true release everything this session holds: stop its lanes and drop its claims. Call it with all=true when you are done, so the devices go back to the pool at once.",
	},
	protocol.CommandApps: {
		title:       "List apps on a Simulator",
		description: "List the apps installed on a Simulator (bundle ids, names, paths). Use it to check whether the dev client is installed." + wakeNote,
	},
	protocol.CommandRecord: {
		title:       "Record a Simulator video",
		description: "operation start begins recording a Simulator's screen (codec h264 or hevc, optional name); stop (job-id) finishes and reports the file.",
	},
	protocol.CommandNetwork: {
		title:       "Shape the connected app's network",
		description: "operation status shows the active network profile on the connected app; set applies profile-id (for example offline or slow); clear restores normal networking.",
	},
	protocol.CommandRecipe: {
		title:       "Run a saved recipe",
		description: "list, get, run (recipe-id, udids), cancel, or status (run-id) for scripted multi-Simulator scenarios saved in RN Devtools.",
	},
	protocol.CommandJobs: {
		title:       "Inspect background jobs",
		description: "list, get (job-id), or cancel (job-id) the desktop's background jobs such as captures and recordings.",
		// cancel aborts a job, possibly another session's, so jobs is not read-only.
	},
	protocol.CommandSlimming: {
		title: "Slim Simulators (SimSlim)",
		description: "SimSlim trims a Simulator's background services so it boots faster and uses less memory; applying a profile reboots the device. " +
			"operation status lists profiles and every device's state; preview (udids, profile-id) shows what a profile would change; " +
			"doctor and verify check a device. apply (udids, profile-id) applies a profile, undo reverts the last managed change, " +
			"restore puts all managed services back. Mutations work only on devices you hold or that are free (device_held otherwise), " +
			"only while the user has enabled SimSlim in RN Devtools, and only on runtime/profile combinations SimSlim has verified or " +
			"the user has approved once; the error says which. Prefer lane (operation up) with slim to slim the device a lane is about to use.",
		readOnly: false,
	},
	protocol.CommandDoctor: {
		title: "Check RN Devtools health",
		description: "Report whether the RN Devtools desktop app is running, the native helpers are trusted, and Simulators are reachable. Call it when another tool reports desktop_unavailable. " +
			"agentSetup is the read-only agent setup check of this Mac's Claude Code and Codex configuration (clients, findings, repairs; at most 30 s old), " +
			"or {status: \"not-checked\", message} when that check could not run; findings are repaired in the desktop (Lanes → Agents → Agent setup checks), not through this tool.",
		readOnly: true,
	},
}

// Resources: read-only views an agent can pull without a tool call.

func staticResources() []map[string]any {
	return []map[string]any{
		{
			"uri":         "rndevtools://simulators",
			"name":        "Simulators",
			"description": "The Simulators on this Mac with state, lanes, and attached agents (JSON).",
			"mimeType":    "application/json",
		},
		{
			"uri":         "rndevtools://lanes",
			"name":        "Lanes",
			"description": "Active lanes: worktree, Simulator, Metro port, owning agent (JSON).",
			"mimeType":    "application/json",
		},
		{
			"uri":         "rndevtools://supabase",
			"name":        "Local Supabase stacks",
			"description": "Every worktree's local Supabase stack on this Mac: branch, status, ports, lanes, and holders (JSON; no URLs or keys).",
			"mimeType":    "application/json",
		},
		{
			"uri":         "rndevtools://agents",
			"name":        "Agent sessions",
			"description": "Coding-agent sessions and the Simulators they hold (JSON).",
			"mimeType":    "application/json",
		},
	}
}

func resourceTemplates() []map[string]any {
	return []map[string]any{
		{
			"uriTemplate": "rndevtools://screen/{udid}",
			"name":        "Simulator screen",
			"description": "A fresh JPEG screenshot of the booted Simulator with this UDID (JPEG keeps a 3x retina frame near 0.5 MB; use the capture tool for PNG).",
			"mimeType":    "image/jpeg",
		},
	}
}

type resourceRequest struct {
	URI  string      `json:"uri"`
	Meta requestMeta `json:"_meta"`
}

func (server *Server) readResource(ctx context.Context, params json.RawMessage) (any, *rpcError) {
	var request resourceRequest
	if err := json.Unmarshal(params, &request); err != nil || request.URI == "" {
		return nil, &rpcError{Code: codeInvalidParams, Message: "resources/read needs a uri"}
	}
	const scheme = "rndevtools://"
	if !strings.HasPrefix(request.URI, scheme) {
		return nil, &rpcError{Code: codeInvalidParams, Message: fmt.Sprintf("unknown resource %q", request.URI)}
	}
	path := strings.TrimPrefix(request.URI, scheme)
	switch {
	case path == "simulators":
		return server.jsonResource(ctx, request, protocol.CommandSimulators, map[string]any{})
	case path == "lanes":
		return server.jsonResource(ctx, request, protocol.CommandLane, map[string]any{"operation": "ls"})
	case path == "supabase":
		return server.jsonResource(ctx, request, protocol.CommandSupabase, map[string]any{"operation": "ls"})
	case path == "agents":
		return server.jsonResource(ctx, request, protocol.CommandAgents, map[string]any{})
	case strings.HasPrefix(path, "screen/"):
		udid := strings.TrimPrefix(path, "screen/")
		if !command.ValidUDID(udid) {
			return nil, &rpcError{Code: codeInvalidParams, Message: "screen resources are addressed by Simulator UDID"}
		}
		return server.screenResource(ctx, request, strings.ToUpper(udid))
	}
	return nil, &rpcError{Code: codeInvalidParams, Message: fmt.Sprintf("unknown resource %q", request.URI)}
}

func (server *Server) jsonResource(ctx context.Context, request resourceRequest, kind protocol.Command, arguments map[string]any) (any, *rpcError) {
	result, rpcErr := server.run(ctx, request.Meta, kind, arguments)
	if rpcErr != nil {
		return nil, rpcErr
	}
	return map[string]any{
		"contents": []any{map[string]any{"uri": request.URI, "mimeType": "application/json", "text": compact(result)}},
	}, nil
}

func (server *Server) screenResource(ctx context.Context, request resourceRequest, udid string) (any, *rpcError) {
	result, rpcErr := server.run(ctx, request.Meta, protocol.CommandCapture, map[string]any{"udid": udid, "format": "jpeg", "wake": false})
	if rpcErr != nil {
		return nil, rpcErr
	}
	var capture struct {
		Path    string `json:"path"`
		Capture struct {
			MimeType string `json:"mimeType"`
		} `json:"capture"`
	}
	if err := json.Unmarshal(result, &capture); err != nil || capture.Path == "" {
		return nil, &rpcError{Code: codeInternal, Message: "the capture completed without a readable path"}
	}
	data, err := server.config.ReadFile(filepath.Clean(capture.Path))
	if err != nil {
		return nil, &rpcError{Code: codeInternal, Message: fmt.Sprintf("read capture: %v", err)}
	}
	if len(data) > maxImageBytes {
		return nil, &rpcError{Code: codeInternal, Message: "the screenshot is too large to embed; use the capture tool and read the path"}
	}
	mimeType := capture.Capture.MimeType
	if mimeType == "" {
		mimeType = "image/jpeg"
	}
	return map[string]any{
		"contents": []any{map[string]any{"uri": request.URI, "mimeType": mimeType, "blob": base64.StdEncoding.EncodeToString(data)}},
	}, nil
}

// run executes a command for a resource read, mapping failures to JSON-RPC
// errors since resources have no isError channel.
func (server *Server) run(ctx context.Context, meta requestMeta, kind protocol.Command, arguments map[string]any) (json.RawMessage, *rpcError) {
	lookup, rpcErr := server.requestLookup(meta)
	if rpcErr != nil {
		return nil, rpcErr
	}
	parsed, err := command.Build(kind, arguments, lookup)
	if err != nil {
		return nil, &rpcError{Code: codeInvalidParams, Message: err.Error()}
	}
	response, err := server.send(ctx, parsed, lookup)
	if err != nil {
		code, message, _, recovery := classifyTransportError(err)
		return nil, &rpcError{Code: codeInternal, Message: fmt.Sprintf("%s: %s", code, message), Data: map[string]any{"recovery": recovery}}
	}
	if !response.OK {
		return nil, &rpcError{Code: codeInternal, Message: fmt.Sprintf("%s: %s", response.Error.Code, response.Error.Message), Data: map[string]any{"recovery": response.Error.Recovery}}
	}
	return response.Result, nil
}
