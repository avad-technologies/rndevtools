package command

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/adalloul0928/rndevtools-cli/internal/protocol"
)

func TestAndroidCommandShapes(t *testing.T) {
	for _, fields := range []string{
		`"operation":"ls"`,
		`"operation":"boot","avd":"_Phone_35-1.0"`,
		`"operation":"shutdown","serial":"emulator-65535"`,
		`"operation":"up","worktreePath":"/app"`,
		`"operation":"up","worktreePath":"/app","avd":"Example","launch":false`,
		`"operation":"up","worktreePath":"/app","serial":"emulator-5556","restart":true`,
		`"operation":"launch","serial":"emulator-5556","restart":true`,
		`"operation":"launch","worktreePath":"/app"`,
		`"operation":"status","worktreePath":"/app"`,
		`"operation":"down","serial":"emulator-5556"`,
		`"operation":"install","serial":"emulator-5556","apkPath":"/tmp/Example App.APK"`,
		`"operation":"capture","serial":"emulator-5556"`,
		`"operation":"input","serial":"emulator-5556","inputKind":"tap","x":0,"y":1`,
		`"operation":"input","serial":"emulator-5556","inputKind":"swipe","fromX":0.2,"fromY":0.8,"toX":0.2,"toY":0.25`,
		`"operation":"input","serial":"emulator-5556","inputKind":"home"`,
		`"operation":"input","serial":"emulator-5556","inputKind":"back"`,
	} {
		if err := Validate(json.RawMessage(`{"kind":"android",`+fields+`}`), protocol.CommandAndroid); err != nil {
			t.Errorf("%s: %v", fields, err)
		}
	}
}

func TestAndroidRejectsAmbiguousOrUnsafeCommands(t *testing.T) {
	const input = `"operation":"input","serial":"emulator-5556",`
	const swipe = input + `"inputKind":"swipe","fromX":0.2,"fromY":0.8,"toX":0.2,"toY":0.25,`
	for _, fields := range []string{
		`"operation":"shell"`,
		`"operation":"ls","serial":"emulator-5556"`,
		`"operation":"ls","inputKind":"tap"`,
		`"operation":"ls","avd":null`,
		`"operation":"ls","agent":{"sessionId":"other"}`,
		`"operation":"boot"`,
		`"operation":"boot","avd":"-flag"`,
		`"operation":"boot","avd":"../Phone"`,
		`"operation":"boot","avd":"Phone","serial":"emulator-5556"`,
		`"operation":"shutdown"`,
		`"operation":"shutdown","serial":"192.168.0.1:5555"`,
		`"operation":"shutdown","serial":"emulator-0999"`,
		`"operation":"shutdown","serial":"emulator-65536"`,
		`"operation":"shutdown","serial":"emulator-5556","avd":"Phone"`,
		`"operation":"up","worktreePath":"/app","avd":"Phone","serial":"emulator-5556"`,
		`"operation":"up","worktreePath":"/app","launch":false,"restart":true`,
		`"operation":"up","worktreePath":"/app\n"`,
		`"operation":"up","worktreePath":"."`,
		`"operation":"up","serial":"emulator-5556"`,
		`"operation":"status"`,
		`"operation":"down","serial":"emulator-5556","worktreePath":"/app"`,
		`"operation":"down","worktreePath":"/app","restart":false`,
		`"operation":"launch","worktreePath":"/app","launch":true`,
		`"operation":"launch","worktreePath":"/app","apkPath":"/app.apk"`,
		`"operation":"install","apkPath":"/app.apk"`,
		`"operation":"install","serial":"emulator-5556","apkPath":"/app.aab"`,
		`"operation":"install","serial":"emulator-5556","apkPath":"app.apk"`,
		`"operation":"install","serial":"emulator-5556","apkPath":"/bad\tpath.apk"`,
		`"operation":"capture","worktreePath":"/app"`,
		`"operation":"capture","serial":"emulator-5556","x":0`,
		`"operation":"input","inputKind":"home"`,
		input + `"inputKind":"text"`,
		input + `"inputKind":"tap","x":0`,
		input + `"inputKind":"tap","x":0.2,"y":1.1`,
		input + `"inputKind":"home","toX":0`,
		input + `"inputKind":"swipe","toX":0.5,"toY":0.5`,
		swipe + `"x":0`,
		swipe + `"durationMs":49`,
		swipe + `"durationMs":5001`,
	} {
		if err := Validate(json.RawMessage(`{"kind":"android",`+fields+`}`), protocol.CommandAndroid); err == nil {
			t.Errorf("accepted %s", fields)
		}
	}
}

func TestAndroidFlagsAndToolArgumentsMatch(t *testing.T) {
	apk, err := filepath.Abs("Example.apk")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		args   string
		fields map[string]any
		wire   string
	}{
		{"--operation up --worktree /app --launch=false", map[string]any{"operation": "up", "worktree": "/app", "launch": false}, `{"kind":"android","operation":"up","worktreePath":"/app","launch":false}`},
		{"--operation boot --avd Phone", map[string]any{"operation": "boot", "avd": "Phone"}, `{"kind":"android","operation":"boot","avd":"Phone"}`},
		{"--operation install --serial emulator-5556 --apk Example.apk", map[string]any{"operation": "install", "serial": "emulator-5556", "apk": apk}, `{"kind":"android","operation":"install","serial":"emulator-5556","apkPath":"` + apk + `"}`},
		{"--operation input --serial emulator-5556 --kind swipe --from-x 0.4 --from-y 0.8 --to-x 0.4 --to-y 0.2 --duration-ms 50",
			map[string]any{"operation": "input", "serial": "emulator-5556", "kind": "swipe", "from-x": 0.4, "from-y": 0.8, "to-x": 0.4, "to-y": 0.2, "duration-ms": float64(50)},
			`{"kind":"android","operation":"input","serial":"emulator-5556","inputKind":"swipe","fromX":0.4,"fromY":0.8,"toX":0.4,"toY":0.2,"durationMs":50}`},
	} {
		cli, err := Parse(protocol.CommandAndroid, strings.Fields(tc.args), strings.NewReader(""), false)
		if err != nil || !sameJSON(t, cli.Command, tc.wire) {
			t.Fatalf("%s: CLI produced %s (%v)", tc.args, cli.Command, err)
		}
		tool, err := Build(protocol.CommandAndroid, tc.fields, nil)
		if err != nil || !sameJSON(t, tool.Command, tc.wire) {
			t.Fatalf("%s: MCP produced %s (%v)", tc.args, tool.Command, err)
		}
		if op := tc.fields["operation"]; (op == "up" || op == "boot") && (cli.Timeout != LongOperationTimeout || tool.Timeout != LongOperationTimeout) {
			t.Fatalf("%s timeout: %s/%s", op, cli.Timeout, tool.Timeout)
		}
	}
	cli, err := Parse(protocol.CommandAndroid, []string{"--operation", "up", "--worktree", "/app", "--request-timeout-ms", "500"}, strings.NewReader(""), false)
	if err != nil || cli.Timeout != 500*time.Millisecond {
		t.Fatalf("explicit timeout: %v %v", cli, err)
	}
	if _, err := Build(protocol.CommandAndroid, map[string]any{"operation": "install", "serial": "emulator-5556", "apk": "Example.apk"}, nil); err == nil {
		t.Fatal("MCP callers have no shared working directory")
	}
}
