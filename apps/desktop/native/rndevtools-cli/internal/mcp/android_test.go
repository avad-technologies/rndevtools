package mcp

import (
	"encoding/base64"
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/adalloul0928/rndevtools-cli/internal/protocol"
)

func TestAndroidToolCatalog(t *testing.T) {
	var android Tool
	for _, tool := range Tools() {
		if tool.Name == "android" {
			android = tool
		}
	}
	if android.Annotations["readOnlyHint"] != false || android.Annotations["destructiveHint"] != true || slices.Contains(ReadOnlyTools(), "android") {
		t.Fatalf("emulator shutdown must require the mutating tool: %+v", android)
	}
	props := android.InputSchema["properties"].(map[string]any)
	operations := props["operation"].(map[string]any)["enum"].([]string)
	if !slices.Equal(operations, []string{"ls", "boot", "shutdown", "up", "status", "launch", "down", "install", "capture", "input"}) || !slices.Equal(android.InputSchema["required"].([]string), []string{"operation"}) {
		t.Fatalf("Android operations: %+v", android.InputSchema)
	}
	for field, typ := range map[string]string{"avd": "string", "serial": "string", "worktree": "string", "apk": "string", "launch": "boolean", "restart": "boolean", "kind": "string", "duration-ms": "integer", "from-x": "number"} {
		if props[field].(map[string]any)["type"] != typ {
			t.Errorf("%s must be %s", field, typ)
		}
	}
}

func TestAndroidMCPScopesMutationsToEachEmulatorAndWorktree(t *testing.T) {
	var order sequencer
	admit := func(fields string) ([]chan struct{}, chan struct{}) {
		params := json.RawMessage(`{"name":"android","arguments":{` + fields + `}}`)
		return order.admit(callScope(rpcRequest{Method: "tools/call", Params: params}))
	}
	_, up := admit(`"operation":"up","worktree":"/app/","serial":"emulator-5556"`)
	if up == nil {
		t.Fatal("up must reserve the serial and worktree")
	}
	if after, done := admit(`"operation":"status","worktree":"/app"`); len(after) != 1 || after[0] != up || done != nil {
		t.Fatal("status must follow up for the same worktree")
	}
	after, tap := admit(`"operation":"input","kind":"tap","x":0.2,"y":0.3,"serial":"emulator-5556"`)
	if len(after) != 1 || after[0] != up || tap == nil {
		t.Fatal("input must follow up for the same serial")
	}
	if after, done := admit(`"operation":"capture","serial":"emulator-5556"`); len(after) != 1 || after[0] != tap || done != nil {
		t.Fatal("capture must follow a tap on the same serial")
	}
	if after, _ := admit(`"operation":"input","serial":"emulator-5558","kind":"back"`); len(after) != 0 {
		t.Fatal("a different emulator must proceed independently")
	}
}

func TestAndroidMCPUsesCodexThreadsAndOnlyEmbedsCaptures(t *testing.T) {
	png := []byte{0x89, 'P', 'N', 'G'}
	server, calls := newTestServer(t, func(r protocol.Request) (protocol.Response, error) {
		return okResponse(r, `{"capture":{"mimeType":"image/png","bytes":4},"path":"/captures/android.png"}`)
	}, map[string][]byte{"/captures/android.png": png}, map[string]string{"CODEX_THREAD_ID": "parent"})
	responses := exchange(t, server,
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"codex-mcp-client"}}}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"android","_meta":{"threadId":"thread-a"},"arguments":{"operation":"up","worktree":"/app-a","serial":"emulator-5556"}}}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"android","_meta":{"threadId":"thread-b"},"arguments":{"operation":"up","worktree":"/app-b","serial":"emulator-5558"}}}`,
		`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"android","_meta":{"threadId":"thread-a"},"arguments":{"operation":"capture","serial":"emulator-5556"}}}`,
		`{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"android","arguments":{"operation":"shutdown"}}}`,
	)
	if len(*calls) != 3 || responses[4]["result"].(map[string]any)["isError"] != true {
		t.Fatal("shutdown without an explicit serial must be rejected before transport")
	}
	for fragment, session := range map[string]string{`"worktreePath":"/app-a"`: "thread-a", `"worktreePath":"/app-b"`: "thread-b", `"operation":"capture"`: "thread-a"} {
		request := callWith(t, *calls, fragment).request
		if request.Agent["sessionId"] != session || request.Agent["kind"] != "codex" || strings.Contains(string(request.Command), `"agent"`) || !strings.Contains(string(request.Command), `"kind":"android"`) {
			t.Fatalf("wrong agent or command: %s %+v", request.Command, request.Agent)
		}
	}
	if content := responses[1]["result"].(map[string]any)["content"].([]any); len(content) != 1 {
		t.Fatal("an up response may never trigger image reads")
	}
	content := responses[3]["result"].(map[string]any)["content"].([]any)
	if len(content) != 2 || content[1].(map[string]any)["data"] != base64.StdEncoding.EncodeToString(png) {
		t.Fatalf("Android PNG was not embedded: %v", content)
	}
}

func TestAndroidMCPFallbackIsPerServerAndSharedWithOtherTools(t *testing.T) {
	start := func() string {
		t.Helper()
		server, calls := newTestServer(t, func(r protocol.Request) (protocol.Response, error) {
			return okResponse(r, `{}`)
		}, nil, nil)
		exchange(t, server,
			`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"T3 Code"}}}`,
			`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"android","arguments":{"operation":"up","worktree":"/app"}}}`,
			`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"android","arguments":{"operation":"input","serial":"emulator-5556","kind":"back"}}}`,
			`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"android","arguments":{"operation":"down","worktree":"/app"}}}`,
			`{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"lane","arguments":{"operation":"ls"}}}`,
			`{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"release","arguments":{"all":true}}}`,
			`{"jsonrpc":"2.0","id":7,"method":"resources/read","params":{"uri":"rndevtools://agents"}}`,
		)
		owner := callWith(t, *calls, `"operation":"up"`).request.Agent
		id, _ := owner["sessionId"].(string)
		if owner["kind"] != "other" || !strings.HasPrefix(id, "mcp-") {
			t.Fatalf("expected scoped fallback session, got %v", owner)
		}
		for _, op := range []string{"input", "down"} {
			if got := callWith(t, *calls, `"operation":"`+op+`"`).request.Agent; got["sessionId"] != id || got["kind"] != "other" {
				t.Errorf("%s changed the Android owner: %v", op, got)
			}
		}
		for _, name := range []string{"lane", "release", "agents"} {
			if got := callWith(t, *calls, `"kind":"`+name+`"`).request.Agent; got["sessionId"] != id || got["kind"] != "other" {
				t.Errorf("%s changed its fallback identity: %v", name, got)
			}
		}
		return id
	}
	if start() == start() {
		t.Fatal("two MCP servers for one client shared an Android owner")
	}
}

func TestAndroidMCPFavorsExplicitSessionsAndScopesAnonymousCalls(t *testing.T) {
	for _, tc := range []struct {
		variable string
		kind     string
	}{
		{"CLAUDE_CODE_SESSION_ID", "claude"},
		{"CODEX_THREAD_ID", "codex"},
		{"RNDEVTOOLS_AGENT_SESSION_ID", "other"},
		{"", "other"},
	} {
		server, calls := newTestServer(t, func(r protocol.Request) (protocol.Response, error) { return okResponse(r, `{}`) }, nil, map[string]string{tc.variable: "session-456"})
		exchange(t, server,
			`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"android","arguments":{"operation":"ls"}}}`,
			`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"doctor","arguments":{}}}`,
		)
		agent := callWith(t, *calls, `"kind":"android"`).request.Agent
		doctor := callWith(t, *calls, `"kind":"doctor"`).request.Agent
		if tc.variable == "" {
			if agent["sessionId"] != server.fallbackID || doctor["sessionId"] != server.fallbackID || doctor["kind"] != "other" {
				t.Fatalf("anonymous calls: Android %v, doctor %v", agent, doctor)
			}
		} else if agent["kind"] != tc.kind || agent["sessionId"] != "session-456" || doctor["sessionId"] != agent["sessionId"] {
			t.Fatalf("%s must identify the same session for every tool: %v, %v", tc.variable, agent, doctor)
		}
	}
}
