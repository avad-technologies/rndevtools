package setup

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func healthFixture(t *testing.T) HealthOptions {
	t.Helper()
	home := t.TempDir()
	if real, err := filepath.EvalSymlinks(home); err == nil {
		home = real
	}
	return HealthOptions{Home: home, Executable: filepath.Join(home, "RN Devtools.app", "rndevtools")}
}
func healthPut(t *testing.T, file, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}
func healthFinding(t *testing.T, options HealthOptions, client, rule string) HealthFinding {
	t.Helper()
	report, err := CheckAgents(options)
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range report.Findings {
		if f.Client == client && f.Rule == rule {
			return f
		}
	}
	t.Fatalf("missing %s %s: %+v", client, rule, report.Findings)
	return HealthFinding{}
}
func healthRepair(t *testing.T, options HealthOptions, client, rule string) HealthPlan {
	t.Helper()
	f := healthFinding(t, options, client, rule)
	plan, err := PlanAgentFix(options, f.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = ApplyAgentFix(options, plan.ID); err != nil {
		t.Fatal(err)
	}
	return plan
}

func TestAgentHealthFreshAndPostSetup(t *testing.T) {
	options := healthFixture(t)
	before, err := CheckAgents(options)
	if err != nil {
		t.Fatal(err)
	}
	for _, client := range before.Clients {
		if client.Connection != "needs-setup" || client.Configuration != "attention" {
			t.Fatalf("fresh client marked ready: %+v", client)
		}
	}
	if _, err = Apply(Options{Home: options.Home, Executable: options.Executable, Agents: []Agent{AgentClaude, AgentCodex}, SkipLink: true}); err != nil {
		t.Fatal(err)
	}
	after, err := CheckAgents(options)
	if err != nil {
		t.Fatal(err)
	}
	for _, client := range after.Clients {
		want := "installed-unverified"
		if client.ID == "codex" {
			want = "command-rules"
		}
		if client.Connection != "configured" || client.Hooks != want {
			t.Fatalf("post-setup wrong: %+v", client)
		}
	}
	final, _ := CheckAgents(options)
	for _, client := range final.Clients {
		if client.Configuration != "checked" {
			t.Fatalf("not checked: %+v", final.Findings)
		}
	}
	if strings.Contains(strings.Join(final.Limitations, " "), "trust") == false {
		t.Fatal("must distinguish installation from trust")
	}
}

func TestAgentHealthTreatsShellSteeringAsOptional(t *testing.T) {
	options := healthFixture(t)
	if _, err := Apply(Options{
		Home: options.Home, Executable: options.Executable,
		Agents: []Agent{AgentClaude, AgentCodex}, SkipLink: true, SkipHook: true,
	}); err != nil {
		t.Fatal(err)
	}
	report, err := CheckAgents(options)
	if err != nil {
		t.Fatal(err)
	}
	for _, client := range report.Clients {
		if client.Configuration != "checked" || client.Connection != "configured" || client.Hooks != "not-verified" {
			t.Fatalf("shell rules should be optional: %+v, %+v", client, report.Findings)
		}
	}
	for client, rule := range map[string]string{"codex": "codex-rules", "claude": "hooks"} {
		finding := healthFinding(t, options, client, rule)
		if finding.Severity != "review" || !strings.Contains(finding.Title, "Optional") || finding.FixLabel == "" {
			t.Fatalf("expected an optional shell control: %+v", finding)
		}
	}
}

func TestAgentHealthRepairsCodexRulesAndPreservesCustomFile(t *testing.T) {
	options := healthFixture(t)
	file := codexRulesPath(options.Home)
	healthRepair(t, options, "codex", "codex-rules")
	if got := string(mustRead(t, file)); got != codexRulesContent() {
		t.Fatal("repair did not install Codex command rules")
	}
	const custom = "# developer-owned policy\n"
	healthPut(t, file, custom)
	finding := healthFinding(t, options, "codex", "codex-rules")
	if finding.FixLabel != "" {
		t.Fatal("repair must leave a developer-owned rules file alone")
	}
	change, err := installCodexRules(options.Home, true)
	if err != nil || change.Action != "skip" || string(mustRead(t, file)) != custom {
		t.Fatalf("setup changed a developer-owned rules file: %+v, %v", change, err)
	}
}

func TestAgentHealthCodexHookPolicyIsNotAnEventDocument(t *testing.T) {
	options := healthFixture(t)
	healthPut(t, filepath.Join(options.Home, ".codex", "config.toml"), "[hooks.notifications]\nenabled = true\n")
	report, _ := CheckAgents(options)
	ids := map[string]bool{}
	for _, f := range report.Findings {
		if f.Rule == "unsupported-config" || ids[f.ID] {
			t.Fatalf("invalid finding: %+v", f)
		}
		ids[f.ID] = true
	}
}

func TestAgentHealthReportsToolFiltersAndDisabledHooksWithoutChangingPolicy(t *testing.T) {
	options := healthFixture(t)
	healthPut(t, filepath.Join(options.Home, ".codex/config.toml"), "[mcp_servers.rndevtools]\ncommand='/example/rndevtools'\nargs=['mcp']\nenabled_tools=['doctor']\n")
	healthPut(t, filepath.Join(options.Home, ".claude/settings.json"), `{"disableAllHooks":true}`)
	for client, rule := range map[string]string{"codex": "tool-filter", "claude": "hooks-disabled"} {
		if f := healthFinding(t, options, client, rule); f.FixLabel != "" {
			t.Fatal("policy must not be changed by a repair")
		}
	}
}

func TestAgentHealthClaudeUsesCanonicalProjectIdentity(t *testing.T) {
	options := healthFixture(t)
	project := filepath.Join(options.Home, "real-project")
	if err := os.Mkdir(project, 0o700); err != nil {
		t.Fatal(err)
	}
	options.Project = filepath.Join(options.Home, "project-link")
	if err := os.Symlink(project, options.Project); err != nil {
		t.Fatal(err)
	}
	healthPut(t, filepath.Join(options.Home, ".claude.json"), `{"mcpServers":{"simview":{"command":"simview"}}}`)
	report, _ := CheckAgents(options)
	for _, f := range report.Findings {
		if f.Client == "claude" && strings.HasPrefix(f.Rule, "controller-") {
			plan, err := PlanAgentFix(options, f.ID)
			if err != nil {
				t.Fatal(err)
			}
			if _, err = ApplyAgentFix(options, plan.ID); err != nil {
				t.Fatal(err)
			}
			raw, _, _ := healthRead(filepath.Join(options.Home, ".claude.json"))
			doc, _ := healthDecode(raw, "json")
			disabled, _ := healthGet(doc, "projects", project, "disabledMcpServers")
			if !healthContains(disabled, "simview") {
				t.Fatal("disable did not target real cwd")
			}
			return
		}
	}
	t.Fatal("controller missing")
}

func TestAgentHealthProjectPluginOverrideAndUnsupportedShapes(t *testing.T) {
	options := healthFixture(t)
	options.Project = filepath.Join(options.Home, "project")
	file := filepath.Join(options.Home, ".codex", "config.toml")
	healthPut(t, file, "[plugins.simview]\nenabled=false\n[projects."+`"`+options.Project+`"`+"]\ntrust_level='trusted'\n")
	projectFile := filepath.Join(options.Project, ".codex", "config.toml")
	healthPut(t, projectFile, "[plugins.simview]\nenabled=true\n")
	f := healthFinding(t, options, "codex", "plugin-controller")
	if f.file != projectFile || f.Scope != "Selected project (Codex)" {
		t.Fatalf("wrong scope: %+v", f)
	}
	healthRepair(t, options, "codex", "plugin-controller")
	raw, _, _ := healthRead(projectFile)
	projectDoc, _ := healthDecode(raw, "toml")
	pluginEnabled, _ := healthGet(projectDoc, "plugins", "simview", "enabled")
	if pluginEnabled != false {
		t.Fatalf("project not disabled: %s", raw)
	}
	for _, content := range []string{"mcp_servers = 'invalid'", "[plugins]\nsimview='invalid'"} {
		healthPut(t, file, content)
		report, err := CheckAgents(options)
		if err != nil {
			t.Fatal(err)
		}
		for _, client := range report.Clients {
			if client.ID == "codex" && client.Configuration != "not-checked" {
				t.Fatal("invalid schema accepted")
			}
		}
		for _, finding := range report.Findings {
			if finding.Client == "codex" && finding.FixLabel != "" {
				t.Fatal("fix offered for invalid schema")
			}
		}
	}
}

func TestAgentHealthClaudeProjectMCPDisabledAndUnknownEnabledFlag(t *testing.T) {
	options := healthFixture(t)
	options.Project = filepath.Join(options.Home, "project")
	healthPut(t, filepath.Join(options.Project, ".mcp.json"), `{"mcpServers":{"simview":{"command":"simview","enabled":false}}}`)
	settingsFile := filepath.Join(options.Project, ".claude", "settings.local.json")
	healthPut(t, settingsFile, `{"disabledMcpjsonServers":["simview"]}`)
	report, _ := CheckAgents(options)
	for _, f := range report.Findings {
		if f.Client == "claude" && strings.HasPrefix(f.Rule, "controller") {
			t.Fatal("disabled project MCP reported enabled")
		}
	}
	healthPut(t, settingsFile, `{}`)
	report, _ = CheckAgents(options)
	found := false
	for _, f := range report.Findings {
		if f.Client == "claude" && strings.HasPrefix(f.Rule, "controller") {
			found = true
		}
	}
	if !found {
		t.Fatal("unsupported Claude enabled=false must not hide a controller")
	}
}

func TestAgentHealthControllerFixUndoBothClients(t *testing.T) {
	for _, client := range []string{"codex", "claude"} {
		t.Run(client, func(t *testing.T) {
			options := healthFixture(t)
			file := filepath.Join(options.Home, ".codex", "config.toml")
			original := "# keep my comments\nmodel = 'example-model'\n[plugins.\"simview@tools\"]\nenabled = true\n[plugins.\"simview@tools\".mcp_servers.simview.tools.tap]\napproval_mode = 'prompt'\n[mcp_servers.cloud.env]\nSECRET = 'sensitive-fixture'\n"
			if client == "claude" {
				file = filepath.Join(options.Home, ".claude", "settings.json")
				original = `{"enabledPlugins":{"simview@tools":true,"docs@tools":true},"env":{"SECRET":"sensitive-fixture"},"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo custom"}]}]}}`
			}
			healthPut(t, file, original)
			plan := healthRepair(t, options, client, "plugin-controller")
			raw, _, _ := healthRead(file)
			format := "toml"
			if client == "claude" {
				format = "json"
			}
			doc, err := healthDecode(raw, format)
			if err != nil {
				t.Fatal(err)
			}
			if client == "codex" {
				v, _ := healthGet(doc, "plugins", "simview@tools", "enabled")
				if v != false || !bytes.Contains(raw, []byte("# keep my comments")) {
					t.Fatal("toggle or comment preservation failed")
				}
			} else {
				v, _ := healthGet(doc, "enabledPlugins", "simview@tools")
				if v != false {
					t.Fatal("plugin still enabled")
				}
			}
			report, _ := CheckAgents(options)
			encoded, _ := json.Marshal(report)
			if bytes.Contains(encoded, []byte("sensitive-fixture")) {
				t.Fatal("secret disclosed")
			}
			if _, err = UndoAgentFix(options, plan.ID); err != nil {
				t.Fatal(err)
			}
			restored, _, _ := healthRead(file)
			if string(restored) != original {
				t.Fatal("undo did not restore exact original")
			}
			if _, err = UndoAgentFix(options, plan.ID); err == nil {
				t.Fatal("double undo must fail")
			}
		})
	}
}

func TestAgentHealthUndoPreservesLaterUnrelatedSettings(t *testing.T) {
	for _, client := range []string{"codex", "claude"} {
		t.Run(client, func(t *testing.T) {
			options := healthFixture(t)
			file := filepath.Join(options.Home, ".codex", "config.toml")
			format := "toml"
			original := "[plugins.\"simview@tools\"]\nenabled = true\n"
			if client == "claude" {
				file = filepath.Join(options.Home, ".claude", "settings.json")
				format = "json"
				original = `{"enabledPlugins":{"simview@tools":true}}`
			}
			healthPut(t, file, original)
			plan := healthRepair(t, options, client, "plugin-controller")
			raw, _, _ := healthRead(file)
			next, err := healthWriteValues(raw, format, []healthValue{{Keys: []string{"unrelated", "theme"}, After: "dark", AfterPresent: true}}, false)
			if err != nil {
				t.Fatal(err)
			}
			healthPut(t, file, string(next))
			if _, err = UndoAgentFix(options, plan.ID); err != nil {
				t.Fatal(err)
			}
			raw, _, _ = healthRead(file)
			doc, _ := healthDecode(raw, format)
			v, _ := healthGet(doc, "unrelated", "theme")
			if v != "dark" {
				t.Fatal("lost unrelated edit")
			}
		})
	}
}

func TestAgentHealthRejectsStalePlanAndChangedUndo(t *testing.T) {
	options := healthFixture(t)
	file := filepath.Join(options.Home, ".codex", "config.toml")
	healthPut(t, file, "[plugins.simview]\nenabled=true\n")
	f := healthFinding(t, options, "codex", "plugin-controller")
	plan, err := PlanAgentFix(options, f.ID)
	if err != nil {
		t.Fatal(err)
	}
	healthPut(t, file, "# another client edited this\n[plugins.simview]\nenabled=true\n")
	if _, err = ApplyAgentFix(options, plan.ID); err == nil || !strings.Contains(err.Error(), "changed") {
		t.Fatalf("stale plan: %v", err)
	}
	plan = healthRepair(t, options, "codex", "plugin-controller")
	healthPut(t, file, "[plugins.simview]\nenabled=true\nmodel='new-value'\n")
	if _, err = UndoAgentFix(options, plan.ID); err == nil {
		t.Fatal("undo overwrote touched setting")
	}
}

func TestAgentHealthTOMLLayouts(t *testing.T) {
	for name, raw := range map[string]string{
		"quoted":  "# comment\n[mcp_servers.\"simview.example\"]\ncommand='simview'\nenabled=true # note\n[mcp_servers.\"simview.example\".env]\nTOKEN='retained'\n",
		"inline":  "mcp_servers = { \"simview.example\" = { command = 'simview', enabled = true, env = { TOKEN = 'retained' } } }\n",
		"dotted":  "mcp_servers.\"simview.example\".command = 'simview'\nmcp_servers.\"simview.example\".enabled = true\n",
		"missing": "[mcp_servers.\"simview.example\"]\ncommand='simview'\n",
	} {
		t.Run(name, func(t *testing.T) {
			next, err := healthTOMLValue([]byte(raw), []string{"mcp_servers", "simview.example", "enabled"}, false, true)
			if err != nil {
				t.Fatal(err)
			}
			doc, err := healthDecode(next, "toml")
			if err != nil {
				t.Fatal(err)
			}
			value, _ := healthGet(doc, "mcp_servers", "simview.example", "enabled")
			if value != false {
				t.Fatal("not disabled")
			}
		})
	}
}

func TestAgentHealthScopeAndDisabledIntegrations(t *testing.T) {
	options := healthFixture(t)
	options.Project = filepath.Join(options.Home, "project")
	_ = os.MkdirAll(options.Project, 0o700)
	healthPut(t, filepath.Join(options.Home, ".claude.json"), `{"mcpServers":{"alias":{"command":"npx","args":["ios-simulator-mcp"]},"supabase":{"url":"https://example.com/mcp"}},"projects":{}}`)
	f := healthFinding(t, options, "claude", "controller-"+healthHash([]byte("alias"))[:8])
	if f.Severity != "info" || !strings.Contains(f.Detail, "exact UDID") {
		t.Fatalf("An installed controller alone does not prove a conflict: %+v", f)
	}
	if f.Scope != "Selected project (Claude Code)" {
		t.Fatal(f.Scope)
	}
	plan, err := PlanAgentFix(options, f.ID)
	if err != nil {
		t.Fatal(err)
	}
	report, err := ApplyAgentFix(options, plan.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, finding := range report.Findings {
		if strings.HasPrefix(finding.Rule, "controller") {
			t.Fatal("disabled MCP still conflicts")
		}
	}
	global := options
	global.Project = ""
	report, _ = CheckAgents(global)
	found := false
	for _, finding := range report.Findings {
		if finding.Rule == "controller" {
			found = true
			if finding.FixLabel != "" {
				t.Fatal("must not invent global Claude disable setting")
			}
		}
	}
	if !found {
		t.Fatal("project toggle disabled other projects")
	}
}

func TestAgentHealthMalformedAndUntrustedConfigsHaveNoFixes(t *testing.T) {
	for _, kind := range []string{"malformed", "untrusted"} {
		t.Run(kind, func(t *testing.T) {
			options := healthFixture(t)
			healthPut(t, filepath.Join(options.Home, ".codex", "config.toml"), "[plugins.simview]\nenabled=true\n")
			if kind == "malformed" {
				healthPut(t, filepath.Join(options.Home, ".codex", "config.toml"), "secret = [ 'private-value'\n")
			} else {
				options.Project = filepath.Join(options.Home, "project")
				healthPut(t, filepath.Join(options.Project, ".codex", "config.toml"), "[mcp_servers.maestro]\ncommand='maestro'\n")
			}
			report, err := CheckAgents(options)
			if err != nil {
				t.Fatal(err)
			}
			for _, f := range report.Findings {
				if f.Client == "codex" && f.FixLabel != "" {
					t.Fatal("ambiguous configuration offered automatic fix")
				}
			}
			raw, _ := json.Marshal(report)
			if bytes.Contains(raw, []byte("private-value")) {
				t.Fatal("parse error leaked content")
			}
		})
	}
}

func TestAgentHealthReadOnlyScanAndPrivateHistory(t *testing.T) {
	options := healthFixture(t)
	if _, err := CheckAgents(options); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(healthStateDir(options)); !os.IsNotExist(err) {
		t.Fatal("scan created state")
	}
	f := healthFinding(t, options, "codex", "routing")
	plan, err := PlanAgentFix(options, f.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{healthStateDir(options), filepath.Join(healthStateDir(options), plan.ID+".json")} {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm()&0o077 != 0 {
			t.Fatal("repair data is not private")
		}
	}
	if _, err = ApplyAgentFix(options, "../../config"); err == nil {
		t.Fatal("accepted invalid identifier")
	}
}

func TestAgentHealthSymlinkAndChangedTarget(t *testing.T) {
	options := healthFixture(t)
	target := filepath.Join(options.Home, "dotfiles", "codex.toml")
	healthPut(t, target, "[plugins.simview]\nenabled=true\n")
	link := filepath.Join(options.Home, ".codex", "config.toml")
	_ = os.MkdirAll(filepath.Dir(link), 0o700)
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	plan := healthRepair(t, options, "codex", "plugin-controller")
	info, _ := os.Lstat(link)
	if info.Mode()&os.ModeSymlink == 0 {
		t.Fatal("destroyed symlink")
	}
	if _, err := UndoAgentFix(options, plan.ID); err != nil {
		t.Fatal(err)
	}
	f := healthFinding(t, options, "codex", "plugin-controller")
	plan, err := PlanAgentFix(options, f.ID)
	if err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(options.Home, "other.toml")
	healthPut(t, other, "[plugins.simview]\nenabled=true\n")
	_ = os.Remove(link)
	_ = os.Symlink(other, link)
	if _, err = ApplyAgentFix(options, plan.ID); err == nil {
		t.Fatal("followed replaced target")
	}
}

func TestAgentHealthConnectionAndHookFixesPreserveCustomPolicy(t *testing.T) {
	options := healthFixture(t)
	healthPut(t, filepath.Join(options.Home, ".codex", "config.toml"), "[mcp_servers.rndevtools]\ncommand='/old/rndevtools'\nargs=['mcp']\nenabled=false\ntool_timeout_sec=900\n[mcp_servers.rndevtools.env]\nCUSTOM='kept'\n")
	healthPut(t, filepath.Join(options.Home, ".claude.json"), `{"mcpServers":{"rndevtools":{"command":"/old/rndevtools","args":["mcp"],"env":{"CUSTOM":"kept"}}}}`)
	for _, client := range []string{"codex", "claude"} {
		healthRepair(t, options, client, "connection")
	}
	healthRepair(t, options, "codex", "codex-rules")
	healthRepair(t, options, "claude", "hooks")
	raw, _, _ := healthRead(filepath.Join(options.Home, ".codex", "config.toml"))
	doc, _ := healthDecode(raw, "toml")
	value, _ := healthGet(doc, "mcp_servers", "rndevtools", "tool_timeout_sec")
	if value != int64(900) {
		t.Fatal("changed timeout")
	}
	value, _ = healthGet(doc, "mcp_servers", "rndevtools", "env", "CUSTOM")
	if value != "kept" {
		t.Fatal("lost env")
	}
}

func TestAgentHealthSkillReviewDoesNotRewriteVendorContent(t *testing.T) {
	options := healthFixture(t)
	file := filepath.Join(options.Home, ".agents", "skills", "expo-demo", "SKILL.md")
	content := "---\nname: expo-demo\n---\n```sh\nxcrun simctl install booted ./App.app\n```\n"
	healthPut(t, file, content)
	f := healthFinding(t, options, "codex", "skill-routing")
	if f.FixLabel != "" || f.Severity != "review" {
		t.Fatal("text became an automatic disable")
	}
	raw, _, _ := healthRead(file)
	if string(raw) != content {
		t.Fatal("modified vendor skill")
	}
}

func TestAgentHealthFindsXcodeBuildMCPAsASimulatorController(t *testing.T) {
	// XcodeBuildMCP (npm package and binary xcodebuildmcp, run as
	// `xcodebuildmcp mcp` or through npx) boots, builds onto, and drives
	// Simulators, so it overlaps RN Devtools' holds like ios-simulator does.
	options := healthFixture(t)
	healthPut(t, filepath.Join(options.Home, ".codex", "config.toml"), "[mcp_servers.xcodebuildmcp]\ncommand = \"/opt/homebrew/bin/xcodebuildmcp\"\nargs = [\"mcp\"]\n[mcp_servers.apple-build]\ncommand = \"npx\"\nargs = [\"-y\", \"xcodebuildmcp@latest\", \"mcp\"]\n")
	healthPut(t, filepath.Join(options.Home, ".claude.json"), `{"mcpServers":{"XcodeBuildMCP":{"type":"stdio","command":"xcodebuildmcp","args":["mcp"]}}}`)
	report, err := CheckAgents(options)
	if err != nil {
		t.Fatal(err)
	}
	found := map[string]int{}
	for _, f := range report.Findings {
		if strings.HasPrefix(f.Rule, "controller") && f.Title == "XcodeBuildMCP can also control simulators" {
			found[f.Client]++
		}
	}
	if found["codex"] != 2 || found["claude"] != 1 {
		t.Fatalf("XcodeBuildMCP controllers found: %v in %+v", found, report.Findings)
	}
}

// healthStoredRepair writes a repair record for options' scope with the given
// id and apply time, as ApplyAgentFix stores one.
func healthStoredRepair(t *testing.T, options HealthOptions, id string, appliedAt int64) {
	t.Helper()
	j := healthJournal{Home: options.Home, Project: options.Project, Executable: options.Executable,
		Plan:    HealthPlan{ID: id, Client: "codex", Title: "Disable plugin in Codex"},
		Receipt: HealthReceipt{ID: id, Client: "codex", Title: "Disable plugin in Codex", Scope: "All Codex projects", AppliedAt: appliedAt, Status: "applied"},
		Before:  []byte("[plugins.simview]\nenabled = true\n"), Format: "toml"}
	if err := healthSaveReceipt(options, j); err != nil {
		t.Fatal(err)
	}
}

func healthHistoryFiles(t *testing.T, options HealthOptions) map[string]bool {
	t.Helper()
	entries, err := os.ReadDir(healthStateDir(options))
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	files := map[string]bool{}
	for _, entry := range entries {
		files[entry.Name()] = true
	}
	return files
}

func TestAgentHealthListsRepairsNewestFirstWithinTheLimit(t *testing.T) {
	// Repair ids are random, so the order of their files says nothing about
	// when they were applied: the newest repair must be listed even when its
	// id sorts after thirty-two older ones.
	options := healthFixture(t)
	for i := 1; i <= 40; i++ {
		healthStoredRepair(t, options, fmt.Sprintf("check-%032x", i), int64(1_000+i))
	}
	newest := "check-" + strings.Repeat("f", 32)
	healthStoredRepair(t, options, newest, 9_000)
	report, err := CheckAgents(options)
	if err != nil {
		t.Fatal(err)
	}
	if len(report.Repairs) != 32 || report.Repairs[0].ID != newest {
		t.Fatalf("want the newest of 41 repairs first, 32 in all; got %d starting with %+v", len(report.Repairs), report.Repairs[0])
	}
	for i := 1; i < len(report.Repairs); i++ {
		if report.Repairs[i-1].AppliedAt < report.Repairs[i].AppliedAt {
			t.Fatalf("repairs are not newest first: %+v", report.Repairs)
		}
	}
	// Applying another repair keeps only the newest 32 records of the scope.
	healthPut(t, filepath.Join(options.Home, ".codex", "config.toml"), "[plugins.simview]\nenabled=true\n")
	plan := healthRepair(t, options, "codex", "plugin-controller")
	files := healthHistoryFiles(t, options)
	summaries := 0
	for name := range files {
		if strings.HasSuffix(name, ".summary.json") {
			summaries++
			if !files[strings.TrimSuffix(name, ".summary.json")+".json"] {
				t.Fatalf("summary %s kept without its record", name)
			}
		}
	}
	if summaries != 32 || !files[plan.ID+".summary.json"] || !files[newest+".json"] || files[fmt.Sprintf("check-%032x", 10)+".json"] {
		t.Fatalf("history after a repair: %v", files)
	}
}

func TestAgentHealthDeletesPreviewsAndOriginalBytesItNoLongerNeeds(t *testing.T) {
	options := healthFixture(t)
	file := filepath.Join(options.Home, ".codex", "config.toml")
	healthPut(t, file, "[plugins.simview]\nenabled=true\n[mcp_servers.cloud.env]\nTOKEN='sensitive-fixture'\n")
	f := healthFinding(t, options, "codex", "plugin-controller")
	stale, err := PlanAgentFix(options, f.ID)
	if err != nil {
		t.Fatal(err)
	}
	fresh, err := PlanAgentFix(options, f.ID)
	if err != nil {
		t.Fatal(err)
	}
	// A preview the user cancelled, or never applied, expires after five
	// minutes; so does the temporary file of a write that was interrupted.
	old := time.Now().Add(-10 * time.Minute)
	leftover := filepath.Join(healthStateDir(options), ".rndevtools-setup-123456")
	healthPut(t, leftover, "TOKEN='sensitive-fixture'")
	for _, path := range []string{filepath.Join(healthStateDir(options), stale.ID+".json"), leftover} {
		if err := os.Chtimes(path, old, old); err != nil {
			t.Fatal(err)
		}
	}
	// The next preview prunes them.
	next, err := PlanAgentFix(options, f.ID)
	if err != nil {
		t.Fatal(err)
	}
	files := healthHistoryFiles(t, options)
	if files[stale.ID+".json"] || files[filepath.Base(leftover)] || !files[fresh.ID+".json"] || !files[next.ID+".json"] {
		t.Fatalf("expired previews must go and fresh ones stay: %v", files)
	}
	// Once a repair is undone, its copy of the original file is not needed.
	if _, err := ApplyAgentFix(options, fresh.ID); err != nil {
		t.Fatal(err)
	}
	report, err := UndoAgentFix(options, fresh.ID)
	if err != nil {
		t.Fatal(err)
	}
	files = healthHistoryFiles(t, options)
	if files[fresh.ID+".json"] || files[fresh.ID+".summary.json"] {
		t.Fatalf("undo must delete the repair's record: %v", files)
	}
	for _, repair := range report.Repairs {
		if repair.ID == fresh.ID {
			t.Fatalf("an undone repair is still offered: %+v", report.Repairs)
		}
	}
	for name := range files {
		raw, _ := os.ReadFile(filepath.Join(healthStateDir(options), name))
		if bytes.Contains(raw, []byte("sensitive-fixture")) {
			t.Fatalf("%s still holds the original configuration", name)
		}
	}
}

func TestAgentHealthChecksOnlyReadWhilePreviewsRepairsAndUndosPrune(t *testing.T) {
	// The check is read-only wherever it runs: the desktop's view, doctor,
	// and before and after setup, --dry-run included. Only a preview, a
	// repair, or an undo prunes what the history no longer needs.
	options := healthFixture(t)
	healthPut(t, filepath.Join(options.Home, ".codex", "config.toml"), "[plugins.simview]\nenabled=true\n")
	finding := healthFinding(t, options, "codex", "plugin-controller")
	routing := healthFinding(t, options, "codex", "routing")
	old := time.Now().Add(-10 * time.Minute)
	expiredPreview := func(finding HealthFinding) string {
		t.Helper()
		plan, err := PlanAgentFix(options, finding.ID)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(filepath.Join(healthStateDir(options), plan.ID+".json"), old, old); err != nil {
			t.Fatal(err)
		}
		return plan.ID + ".json"
	}
	stale := expiredPreview(finding)
	leftover := filepath.Join(healthStateDir(options), ".rndevtools-setup-123456")
	healthPut(t, leftover, "")
	if err := os.Chtimes(leftover, old, old); err != nil {
		t.Fatal(err)
	}
	before := healthHistoryFiles(t, options)
	for range 2 {
		if _, err := CheckAgents(options); err != nil {
			t.Fatal(err)
		}
	}
	if after := healthHistoryFiles(t, options); !maps.Equal(after, before) {
		t.Fatalf("the check changed the history: %v, was %v", after, before)
	}
	fresh, err := PlanAgentFix(options, finding.ID)
	if err != nil {
		t.Fatal(err)
	}
	if files := healthHistoryFiles(t, options); files[stale] || files[filepath.Base(leftover)] || !files[fresh.ID+".json"] {
		t.Fatalf("a preview must prune what expired and keep itself: %v", files)
	}
	stale = expiredPreview(routing)
	if _, err := ApplyAgentFix(options, fresh.ID); err != nil {
		t.Fatal(err)
	}
	if files := healthHistoryFiles(t, options); files[stale] || !files[fresh.ID+".summary.json"] {
		t.Fatalf("a repair must prune what expired and keep itself: %v", files)
	}
	stale = expiredPreview(routing)
	if _, err := UndoAgentFix(options, fresh.ID); err != nil {
		t.Fatal(err)
	}
	if files := healthHistoryFiles(t, options); files[stale] || files[fresh.ID+".json"] {
		t.Fatalf("an undo must prune what expired and its own record: %v", files)
	}
}

func TestAgentHealthDeletesTheUndoneRepairsEarlierBuildsKept(t *testing.T) {
	// Builds before undo deleted a repair's record marked it undone instead,
	// and kept it, with its copies of the configuration, until 32 newer
	// repairs of its scope pushed it out. Undo cannot use one again, so
	// pruning deletes it in any scope, and it no longer takes the place of a
	// repair that undo can still reach.
	options := healthFixture(t)
	other := options
	other.Project = filepath.Join(options.Home, "code", "example-app")
	undone := func(options HealthOptions, id string, appliedAt int64) {
		t.Helper()
		j := healthJournal{Home: options.Home, Project: options.Project, Executable: options.Executable,
			Plan:    HealthPlan{ID: id, Client: "codex", Title: "Disable plugin in Codex"},
			Receipt: HealthReceipt{ID: id, Client: "codex", Title: "Disable plugin in Codex", Scope: "All Codex projects", AppliedAt: appliedAt, Status: "undone"},
			Before:  []byte("[mcp_servers.cloud.env]\nTOKEN = 'sensitive-fixture'\n"), Format: "toml"}
		if err := healthSaveReceipt(options, j); err != nil {
			t.Fatal(err)
		}
	}
	applied := fmt.Sprintf("check-%032x", 1)
	healthStoredRepair(t, options, applied, 1_000)
	gone := []string{}
	for i := 2; i <= 40; i++ {
		id := fmt.Sprintf("check-%032x", i)
		undone(options, id, int64(1_000+i))
		gone = append(gone, id)
	}
	elsewhere := fmt.Sprintf("check-%032x", 99)
	undone(other, elsewhere, 5_000)
	gone = append(gone, elsewhere)
	if report, _ := CheckAgents(options); len(report.Repairs) != 1 || report.Repairs[0].ID != applied {
		t.Fatalf("the report lists only the repair undo can reach: %+v", report.Repairs)
	}
	healthPut(t, filepath.Join(options.Home, ".codex", "config.toml"), "[plugins.simview]\nenabled=true\n")
	plan := healthRepair(t, options, "codex", "plugin-controller")
	files := healthHistoryFiles(t, options)
	for _, id := range gone {
		if files[id+".json"] || files[id+".summary.json"] {
			t.Fatalf("the undone repair %s kept its record: %v", id, files)
		}
	}
	for _, id := range []string{applied, plan.ID} {
		if !files[id+".json"] || !files[id+".summary.json"] {
			t.Fatalf("undone repairs pushed out %s, which undo can reach: %v", id, files)
		}
	}
	for name := range files {
		if raw, _ := os.ReadFile(filepath.Join(healthStateDir(options), name)); bytes.Contains(raw, []byte("sensitive-fixture")) {
			t.Fatalf("%s still holds a copy of the configuration", name)
		}
	}
}

func TestAgentHealthPrunesNothingFromAHistoryItCannotListWhole(t *testing.T) {
	// One listing reads at most healthHistoryEntries files, in no particular
	// order. Past that, a repair's summary can be left out of it while it is
	// on disk, so that its record looks like an expired preview, or its
	// record left out, so that the summary looks orphaned. A history that one
	// listing cannot hold is therefore not pruned at all.
	options := healthFixture(t)
	dir, err := healthPrivateDir(options)
	if err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-10 * time.Minute)
	age := func(name string) {
		t.Helper()
		if err := os.Chtimes(filepath.Join(dir, name), old, old); err != nil {
			t.Fatal(err)
		}
	}
	kept := []string{}
	for i := 1; i <= 8; i++ {
		id := fmt.Sprintf("check-%032x", i)
		healthStoredRepair(t, options, id, int64(1_000+i))
		for _, name := range []string{id + ".json", id + ".summary.json"} {
			age(name)
			kept = append(kept, name)
		}
	}
	previews := []string{}
	for i := 1; i <= healthHistoryEntries; i++ {
		name := fmt.Sprintf("check-%032x.json", 1<<20+i)
		if err := os.WriteFile(filepath.Join(dir, name), []byte(`{"plan":{}}`), 0o600); err != nil {
			t.Fatal(err)
		}
		age(name)
		previews = append(previews, name)
	}
	healthPut(t, filepath.Join(options.Home, ".codex", "config.toml"), "[plugins.simview]\nenabled=true\n")
	plan := healthRepair(t, options, "codex", "plugin-controller")
	kept = append(kept, plan.ID+".json", plan.ID+".summary.json")
	missing := func(names []string) []string {
		gone := []string{}
		for _, name := range names {
			if _, err := os.Lstat(filepath.Join(dir, name)); err != nil {
				gone = append(gone, name)
			}
		}
		return gone
	}
	if gone := missing(append(append([]string{}, kept...), previews...)); len(gone) > 0 {
		t.Fatalf("a history one listing cannot hold was pruned: %d files gone, starting with %v", len(gone), gone[:min(len(gone), 4)])
	}
	// Once it fits in one listing again, expired previews go and every
	// repair keeps its pair.
	for _, name := range previews[8:] {
		if err := os.Remove(filepath.Join(dir, name)); err != nil {
			t.Fatal(err)
		}
	}
	healthPut(t, filepath.Join(options.Home, ".claude", "settings.json"), `{"enabledPlugins":{"simview@tools":true}}`)
	plan = healthRepair(t, options, "claude", "plugin-controller")
	kept = append(kept, plan.ID+".json", plan.ID+".summary.json")
	if gone := missing(kept); len(gone) > 0 {
		t.Fatalf("repairs lost files: %v", gone)
	}
	if gone := missing(previews[:8]); len(gone) != 8 {
		t.Fatalf("expired previews kept from a whole listing: %v", previews[:8])
	}
}

func TestAgentHealthPlanNamesTheFileItWritesThroughALink(t *testing.T) {
	// A dotfiles link is edited where it points; the preview says so.
	options := healthFixture(t)
	target := filepath.Join(options.Home, "dotfiles", "codex.toml")
	healthPut(t, target, "[plugins.simview]\nenabled=true\n")
	link := filepath.Join(options.Home, ".codex", "config.toml")
	if err := os.MkdirAll(filepath.Dir(link), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	plan, err := PlanAgentFix(options, healthFinding(t, options, "codex", "plugin-controller").ID)
	if err != nil {
		t.Fatal(err)
	}
	if plan.Source != "~/.codex/config.toml" || plan.Target != "~/dotfiles/codex.toml" {
		t.Fatalf("the preview must name the file it writes: %+v", plan)
	}
	// A plain file is written where it is, and the preview names it once.
	healthPut(t, filepath.Join(options.Home, ".claude", "settings.json"), `{"enabledPlugins":{"simview@tools":true}}`)
	plan, err = PlanAgentFix(options, healthFinding(t, options, "claude", "plugin-controller").ID)
	if err != nil {
		t.Fatal(err)
	}
	if plan.Target != "" {
		t.Fatalf("a plain file needs no second name: %+v", plan)
	}
}

func TestAgentHealthPlanNamesNoLinkAboveTheConfigurationHome(t *testing.T) {
	// The home itself can be reached through links: macOS keeps temporary
	// directories under /var, a link to /private/var, and a home can be a
	// link to another volume. A plain file in it is written where it is, so
	// the preview names no second file; a link inside the home still names
	// the file it resolves to.
	base := t.TempDir()
	real := filepath.Join(base, "volume", "example")
	if err := os.MkdirAll(real, 0o700); err != nil {
		t.Fatal(err)
	}
	home := filepath.Join(base, "home")
	if err := os.Symlink(real, home); err != nil {
		t.Fatal(err)
	}
	options := HealthOptions{Home: home, Executable: filepath.Join(home, "RN Devtools.app", "rndevtools")}
	plan := func(client string) HealthPlan {
		t.Helper()
		plan, err := PlanAgentFix(options, healthFinding(t, options, client, "plugin-controller").ID)
		if err != nil {
			t.Fatal(err)
		}
		return plan
	}
	settings := filepath.Join(home, ".claude", "settings.json")
	original := `{"enabledPlugins":{"simview@tools":true}}`
	healthPut(t, settings, original)
	got := plan("claude")
	if got.Source != "~/.claude/settings.json" || got.Target != "" {
		t.Fatalf("a plain file in a home reached through a link needs no second name: %+v", got)
	}
	if _, err := ApplyAgentFix(options, got.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := UndoAgentFix(options, got.ID); err != nil || string(mustRead(t, settings)) != original {
		t.Fatalf("undo through the home's link: %v", err)
	}
	target := filepath.Join(home, "dotfiles", "codex.toml")
	healthPut(t, target, "[plugins.simview]\nenabled=true\n")
	if err := os.MkdirAll(filepath.Join(home, ".codex"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(home, ".codex", "config.toml")); err != nil {
		t.Fatal(err)
	}
	if got := plan("codex"); got.Source != "~/.codex/config.toml" || got.Target != "~/dotfiles/codex.toml" {
		t.Fatalf("a link inside the home must name the file it writes: %+v", got)
	}
	// So does a link to a directory inside the home.
	if err := os.RemoveAll(filepath.Join(home, ".codex")); err != nil {
		t.Fatal(err)
	}
	healthPut(t, filepath.Join(home, "dotfiles", "codex", "config.toml"), "[plugins.simview]\nenabled=true\n")
	if err := os.Symlink(filepath.Join(home, "dotfiles", "codex"), filepath.Join(home, ".codex")); err != nil {
		t.Fatal(err)
	}
	if got := plan("codex"); got.Target != "~/dotfiles/codex/config.toml" {
		t.Fatalf("a directory link inside the home must name the file it writes: %+v", got)
	}
}

func TestAgentHealthOffersNoProjectRepairThatWritesOutsideTheProject(t *testing.T) {
	// A repository can commit .claude/settings.local.json as a link to the
	// user's own settings. A "Selected project" repair through it would edit
	// every project, so none is offered, and the user settings stay as they are.
	options := healthFixture(t)
	options.Project = filepath.Join(options.Home, "code", "example-app")
	global := filepath.Join(options.Home, ".claude", "settings.json")
	original := `{"enabledPlugins":{"simview@tools":true}}`
	healthPut(t, global, original)
	local := filepath.Join(options.Project, ".claude", "settings.local.json")
	if err := os.MkdirAll(filepath.Dir(local), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../../../.claude/settings.json", local); err != nil {
		t.Fatal(err)
	}
	f := healthFinding(t, options, "claude", "plugin-controller")
	if f.Scope != "Selected project (Claude Code)" || f.FixLabel != "" || !strings.Contains(f.Detail, "outside the project") || !strings.Contains(f.Detail, "~/.claude/settings.json") {
		t.Fatalf("a project repair that writes outside the project must not be offered: %+v", f)
	}
	if _, err := PlanAgentFix(options, f.ID); err == nil {
		t.Fatal("planned a project repair outside the project")
	}
	f.FixLabel = "Disable plugin in Claude"
	if _, err := prepareHealthFix(options, f); err == nil || !strings.Contains(err.Error(), "outside the project") {
		t.Fatalf("prepare must refuse it too: %v", err)
	}
	if string(mustRead(t, global)) != original {
		t.Fatal("user settings changed")
	}
}

func TestAgentHealthRaisesAShortCodexToolTimeoutAsSetupDoes(t *testing.T) {
	// Setup raises a Codex tool timeout below 240 s, which a cold lane or
	// Supabase start over MCP can exceed; the check and its repair agree.
	for _, row := range []struct {
		setting string
		flagged bool
		want    any
	}{
		{"tool_timeout_sec = 60\n", true, int64(codexToolTimeoutSeconds)},
		{"tool_timeout_sec = 0\n", true, int64(codexToolTimeoutSeconds)},
		{"", true, int64(codexToolTimeoutSeconds)},
		{"tool_timeout_sec = 240\n", false, int64(240)},
		{"tool_timeout_sec = 900\n", false, int64(900)},
	} {
		options := healthFixture(t)
		file := filepath.Join(options.Home, ".codex", "config.toml")
		healthPut(t, file, "[mcp_servers.rndevtools]\ncommand = "+tomlString(options.Executable)+"\nargs = [\"mcp\"]\n"+row.setting)
		report, err := CheckAgents(options)
		if err != nil {
			t.Fatal(err)
		}
		flagged := false
		for _, f := range report.Findings {
			flagged = flagged || (f.Client == "codex" && f.Rule == "connection")
		}
		if flagged != row.flagged {
			t.Fatalf("%q: connection finding %v, want %v", row.setting, flagged, row.flagged)
		}
		if row.flagged {
			healthRepair(t, options, "codex", "connection")
		}
		raw, _, _ := healthRead(file)
		doc, _ := healthDecode(raw, "toml")
		if value, _ := healthGet(doc, "mcp_servers", "rndevtools", "tool_timeout_sec"); value != row.want {
			t.Fatalf("%q: timeout %#v after the check, want %#v", row.setting, value, row.want)
		}
		merged, err := mergeCodexServer(raw, options.Executable)
		if err != nil || !bytes.Equal(merged, raw) {
			t.Fatalf("%q: setup would still change the repaired configuration:\n%s", row.setting, merged)
		}
	}
}

func TestAgentHealthAcceptsGuidanceSetupInstalledInTheProject(t *testing.T) {
	// setup --project installs the skills into the project and the routing
	// block into its AGENTS.md instead of the user directories. Checked with
	// that project, they count; user-level copies are not reported missing.
	options := healthFixture(t)
	options.Project = filepath.Join(options.Home, "code", "example-app")
	if _, err := Apply(Options{Home: options.Home, Executable: options.Executable, Project: options.Project, Agents: []Agent{AgentClaude, AgentCodex}, SkipLink: true}); err != nil {
		t.Fatal(err)
	}
	rules := func(options HealthOptions) map[string]bool {
		report, err := CheckAgents(options)
		if err != nil {
			t.Fatal(err)
		}
		found := map[string]bool{}
		for _, f := range report.Findings {
			found[f.Client+" "+f.Rule] = true
		}
		return found
	}
	found := rules(options)
	// Claude Code reads CLAUDE.md, which setup wrote to import AGENTS.md.
	for _, rule := range []string{"codex routing", "claude routing", "codex skill-rndevtools-lanes", "codex skill-rndevtools-supabase", "claude skill-rndevtools-lanes", "claude skill-rndevtools-supabase"} {
		if found[rule] {
			t.Errorf("reported %s although setup installed it in the project: %v", rule, found)
		}
	}
	// A CLAUDE.md of the project's own that does not import AGENTS.md does
	// not route Claude, and setup leaves it alone.
	healthPut(t, filepath.Join(options.Project, "CLAUDE.md"), "# Example app\n")
	if _, err := Apply(Options{Home: options.Home, Executable: options.Executable, Project: options.Project, Agents: []Agent{AgentClaude}, SkipLink: true}); err != nil {
		t.Fatal(err)
	}
	if !rules(options)["claude routing"] {
		t.Fatalf("Claude reads CLAUDE.md, not AGENTS.md: %v", found)
	}
	healthPut(t, filepath.Join(options.Project, "CLAUDE.md"), "# Example app\n\n@AGENTS.md\n")
	if rules(options)["claude routing"] {
		t.Fatal("a CLAUDE.md that imports the project's AGENTS.md routes Claude")
	}
	// A stale user-level copy is still loaded in every project, so it is still
	// reported, and so is everything missing when no project is selected.
	healthPut(t, filepath.Join(options.Home, ".agents", "skills", "rndevtools-lanes", "SKILL.md"), "outdated\n")
	if !rules(options)["codex skill-rndevtools-lanes"] {
		t.Fatal("a stale user-level skill must be reported")
	}
	global := options
	global.Project = ""
	found = rules(global)
	for _, rule := range []string{"codex routing", "claude routing", "codex skill-rndevtools-supabase", "claude skill-rndevtools-lanes"} {
		if !found[rule] {
			t.Errorf("user scope must report missing %s: %v", rule, found)
		}
	}
}

func TestAgentHealthReadsAProjectClaudeMDAsSetupDoes(t *testing.T) {
	// Claude Code reads a block in the project's CLAUDE.md as well as the
	// AGENTS.md the file imports, so setup keeps such a block current, also
	// beside the import, and leaves markers that do not pair up alone. The
	// check reads the file the same way: a block, or markers, route Claude
	// only when the block is current, whatever the import says.
	options := healthFixture(t)
	options.Project = filepath.Join(options.Home, "code", "example-app")
	apply := func() {
		t.Helper()
		if _, err := Apply(Options{Home: options.Home, Executable: options.Executable, Project: options.Project, Agents: []Agent{AgentClaude, AgentCodex}, SkipLink: true}); err != nil {
			t.Fatal(err)
		}
	}
	routed := func() bool {
		t.Helper()
		report, err := CheckAgents(options)
		if err != nil {
			t.Fatal(err)
		}
		for _, f := range report.Findings {
			if f.Client == "claude" && f.Rule == "routing" {
				return false
			}
		}
		return true
	}
	apply()
	claude := filepath.Join(options.Project, "CLAUDE.md")
	stale := "<!-- rndevtools:start -->\nold\n<!-- rndevtools:end -->\n"
	for _, row := range []struct {
		name, content string
		routed        bool
	}{
		{"an import", "# Example app\n\n@AGENTS.md\n", true},
		{"an import and a current block", "# Example app\n\n@AGENTS.md\n\n" + AgentsBlock(options.Project), true},
		{"an import and a stale block", "# Example app\n\n@AGENTS.md\n\n" + stale, false},
		{"an import and unpaired markers", "# Example app\n\n@AGENTS.md\n\n<!-- rndevtools:start -->\nold\n", false},
		{"a current block", "# Example app\n\n" + AgentsBlock(options.Project), true},
		{"a stale block", "# Example app\n\n" + stale, false},
	} {
		healthPut(t, claude, row.content)
		if got := routed(); got != row.routed {
			t.Errorf("%s: Claude routed %v, want %v", row.name, got, row.routed)
		}
	}
	// Setup brings a stale block beside the import up to date, and the check
	// then agrees with it.
	healthPut(t, claude, "# Example app\n\n@AGENTS.md\n\n"+stale)
	apply()
	if !routed() {
		t.Fatalf("setup updated the block, yet Claude reads as not routed:\n%s", mustRead(t, claude))
	}
}

func TestAgentHealthScopesUseTheClientsDisplayNames(t *testing.T) {
	// A finding without an explicit scope applies to the user configuration
	// of its client, named as the desktop names it.
	options := healthFixture(t)
	report, err := CheckAgents(options)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"codex": "All Codex projects", "claude": "All Claude Code projects"}
	for _, f := range report.Findings {
		if f.Scope != want[f.Client] {
			t.Errorf("%s %s has scope %q, want %q", f.Client, f.Rule, f.Scope, want[f.Client])
		}
	}
}
