package setup

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestSupabaseStackConfigDocuments(t *testing.T) {
	fixture := newSupabaseFixture(t)
	for _, name := range []string{"config.json", "config.jsonc"} {
		t.Run(name, func(t *testing.T) {
			dir := filepath.Join(fixture.base, name)
			config := filepath.Join(dir, "supabase", name)
			write(t, config, "\uFEFF"+`{
				// Preserve tokens that look like comments inside strings.
				"site": "https://example.com/\"/*",
				"ports": [54321, 54322, /* trailing comma */ ],
				"experimental": {"stack": { "enabled": true, }, },
			}`)
			fixture.expect(t, dir, "supabase start", "--runtime native")
			fixture.expect(t, fixture.plain, "supabase start --workdir "+dir, "--runtime native")
			fixture.expect(t, dir, "supabase start --runtime native")
			write(t, filepath.Join(dir, "supabase", "config.toml"), "[experimental.stack]\nenabled = true")
			for _, document := range []string{
				`{"experimental":{"stack":{"enabled":false}}}`,
				`{"experimental":{"stack":{"enabled":"true"}}}`,
				`{"experimental":{"stack":{"Enabled":true}}}`,
				`{"experimental":{"stack":{"enabled":tr/*comment*/ue}}}`,
				`{"experimental":{"stack":true}} /* unterminated`,
				`{"experimental":{"stack":true}, "invalid":[,]}`,
				`{"experimental":{"stack":true}, "invalid":,}`,
				strings.Repeat(" ", maxConfigBytes) + `{"experimental":{"stack":true}}`,
			} {
				write(t, config, document)
				fixture.expect(t, dir, "supabase start")
			}
		})
	}

	// The feature probe chooses JSON first. The CLI subsequently rejects
	// conflicting JSON and JSONC documents when it validates the project.
	write(t, filepath.Join(fixture.linked, "supabase", "config.json"), `{"experimental":{"stack":false}}`)
	write(t, filepath.Join(fixture.linked, "supabase", "config.jsonc"), `{"experimental":{"stack":true}}`)
	fixture.expect(t, fixture.linked, "supabase start")

	// A nested JSONC project is independent of its managed parent.
	child := filepath.Join(fixture.managed, "apps", "mobile")
	write(t, filepath.Join(child, "supabase", "config.jsonc"), `{"experimental":{"stack":{"enabled":true}}}`)
	fixture.expect(t, child, "supabase start", "--runtime native")
	fixture.expect(t, child, "supabase start --runtime native")
}

func TestSupabaseStackFlagPrecedence(t *testing.T) {
	fixture := newSupabaseFixture(t)
	const current = "SUPABASE_EXPERIMENTAL_STACK_ENABLED"
	const legacy = "SUPABASE_EXPERIMENTAL_STACK"

	for _, enabled := range []string{"1", "true", "T", "t", "True", "TRUE"} {
		fixture.expect(t, fixture.legacy, "env "+current+"="+enabled+" npx supabase start", "--runtime native")
	}
	for _, disabled := range []string{"0", "false", "F", "f", "False", "FALSE", "invalid"} {
		fixture.expect(t, fixture.linked, current+"="+disabled+" supabase start")
	}
	fixture.env[current] = "1"
	fixture.expect(t, fixture.legacy, legacy+"=0 supabase start", "--runtime native")
	fixture.expect(t, fixture.linked, current+"=0 supabase start")
	fixture.env[current] = "false"
	fixture.expect(t, fixture.linked, legacy+"=1 supabase start")
	fixture.expect(t, fixture.legacy, current+"=1 supabase start", "--runtime native")
	fixture.expect(t, fixture.linked, current+"= supabase start", "--runtime native")
}

func TestSupabaseStackSelectorsAndInstall(t *testing.T) {
	fixture := newSupabaseFixture(t)
	for _, selector := range []string{"--stack abcd", "--stack=51f69c1b", "--stack " + strings.Repeat("a1", 32), "--stack-id 51f69c1b"} {
		for _, cwd := range []string{fixture.managed, fixture.linked, fixture.legacy} {
			fixture.expect(t, cwd, "supabase stack stop "+selector, "may stop another agent's stack")
			fixture.expect(t, cwd, "pnpm exec supabase stack restart "+selector, "may restart another agent's stack")
			fixture.expect(t, cwd, "supabase stack stop "+selector+" --help")
		}
	}
	// These selectors cannot resolve to another project's ID.
	for _, name := range []string{"dev", "abc", "feature-a", "live", "ABCD"} {
		fixture.expect(t, fixture.linked, "supabase stack stop --stack "+name)
	}
	fixture.expect(t, fixture.linked, "SUPABASE_STACK=1234 supabase stack stop")
	fixture.expect(t, fixture.linked, "supabase stack restart --workdir "+fixture.managed, "another agent's stack")
	fixture.expect(t, fixture.linked, "supabase stack install --frozen", "supabase stack install --runtime native --frozen")
	fixture.expect(t, fixture.linked, "supabase stack install --runtime native --frozen")
	fixture.expect(t, fixture.legacy, "supabase stack install")
	fixture.expect(t, fixture.managed, "supabase stack install", "rndevtools supabase --operation up")
	fixture.steering.enabled = false
	fixture.expect(t, fixture.managed, "supabase stack stop --stack abcd")
	fixture.expect(t, fixture.linked, "supabase stack install")
}
