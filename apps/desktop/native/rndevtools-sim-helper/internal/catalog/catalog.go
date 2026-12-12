// Package catalog projects the pinned SimSlim library catalog into this tool's
// bounded helper protocol. SimSlim remains the only source of daemon labels,
// category metadata, overlap behavior, and restore-only services.
package catalog

import (
	"fmt"
	"sort"

	"github.com/mobai-app/simslim"
)

const (
	Version                      = "simslim-v0.16.0-364ace33-rndevtools.1-presets.3"
	UpstreamCommit               = "364ace333750c62980e13365a8abc1c98fd2135b"
	UpstreamProfilesHash         = "87d457cbc4a8a984d916b0d42a5cd51a5226bb01f1b6b92f152656ed2513d941"
	PatchSet                     = "rndevtools.1"
	UpstreamSourceManifestSHA256 = "eaef517f10003175de281c725eabd0d83c8a6ae14b896fa4b0c5ea268bda2673"
	PatchSHA256                  = "25f6b0cd7dd7592495c5343d1dc17d73cfbbf3650cb627676533157f70b9a59f"
	VendoredSourceManifestSHA256 = "cdc109bdd20840b12afb762103e5a1a3616483078307eede11410c1b46fc83fc"
)

type Category struct {
	ID             string   `json:"id"`
	Name           string   `json:"name"`
	Description    string   `json:"description"`
	Downside       string   `json:"downside"`
	ApproxMemoryMB int      `json:"approxMemoryMB"`
	ServiceIDs     []string `json:"serviceIds"`
}

type Profile struct {
	ID                  string   `json:"id"`
	Name                string   `json:"name"`
	Description         string   `json:"description"`
	CategoryIDs         []string `json:"categoryIds"`
	PreservedServiceIDs []string `json:"preservedServiceIds,omitempty"`
	Experimental        bool     `json:"experimental"`
}

// These jobs remained registered after reboot in real iOS 26.5 apply tests.
// Keep them enabled in the bundled presets instead of weakening registration proof.
// They remain in the upstream mutation universe so legacy overrides can be restored.
// Upstream v0.12.2 made assistantd and gamed restore-only on its own side, so
// they are no longer slimmable and do not need to be listed here.
var preservedServiceIDs = []string{
	"com.apple.MapKit.SnapshotService",
	"com.apple.siri.acousticsignature",
	"com.apple.siri.context.service",
}

var profiles = []Profile{
	{
		ID: "rndevtools-development", Name: "App Development",
		Description:         "A conservative profile that reduces nonessential background work while preserving common app development capabilities.",
		CategoryIDs:         []string{"siri", "family", "apps", "telemetry"},
		PreservedServiceIDs: preservedServiceIDs,
		Experimental:        true,
	},
	{
		ID: "rndevtools-ui-automation", Name: "UI Automation",
		Description: "A stronger automation profile that preserves push, universal links, account and keychain, purchases, personal data, and health capabilities.",
		CategoryIDs: []string{
			"widgets", "siri", "search", "family", "photos", "apps", "messaging",
			"connectivity", "telemetry", "other",
		},
		PreservedServiceIDs: preservedServiceIDs,
		Experimental:        true,
	},
	{
		ID: "maximum-density", Name: "Maximum Density",
		Description:  "The complete pinned SimSlim profile. Many simulator capabilities will stop working.",
		CategoryIDs:  categoryIDs(),
		Experimental: true,
	},
}

var legacyProfileAliases = map[string]string{
	"ui-automation":    "rndevtools-ui-automation",
	"maximum-slimming": "maximum-density",
}

func Categories() []Category {
	out := make([]Category, 0, len(simslim.Categories))
	for _, category := range simslim.Categories {
		out = append(out, Category{
			ID:             category.ID,
			Name:           category.Name,
			Description:    category.Description,
			Downside:       category.Downside,
			ApproxMemoryMB: category.ApproxMemoryMB,
			ServiceIDs:     append([]string(nil), category.Labels...),
		})
	}
	return out
}

func Profiles() []Profile {
	out := make([]Profile, len(profiles))
	for i, profile := range profiles {
		out[i] = profile
		out[i].CategoryIDs = append([]string(nil), profile.CategoryIDs...)
		out[i].PreservedServiceIDs = append([]string(nil), profile.PreservedServiceIDs...)
	}
	return out
}

func ProfileByID(id string) (Profile, bool) {
	if canonicalID, aliased := legacyProfileAliases[id]; aliased {
		id = canonicalID
	}
	for _, profile := range profiles {
		if profile.ID == id {
			profile.CategoryIDs = append([]string(nil), profile.CategoryIDs...)
			profile.PreservedServiceIDs = append([]string(nil), profile.PreservedServiceIDs...)
			return profile, true
		}
	}
	return Profile{}, false
}

// ManagedServiceIDs is the exact mutation universe owned by pinned SimSlim.
// AlwaysEnabled labels are included only so legacy disabled state can be
// repaired; they are never part of a desired slim profile.
func ManagedServiceIDs() []string {
	set := simslim.SlimmableSet()
	for _, category := range simslim.Categories {
		for _, service := range category.AlwaysEnabled {
			set[service.Label] = true
		}
	}
	return sortedKeys(set)
}

func DesiredServiceIDs(profileID string) ([]string, error) {
	profile, ok := ProfileByID(profileID)
	if !ok {
		return nil, fmt.Errorf("unknown profile %q", profileID)
	}
	return desiredForCategories(profile.CategoryIDs, profile.PreservedServiceIDs...)
}

func desiredForCategories(categoryIDs []string, preservedServiceIDs ...string) ([]string, error) {
	selected := make(map[string]bool, len(categoryIDs))
	for _, id := range categoryIDs {
		if _, known := simslim.CategoryByID(id); !known {
			return nil, fmt.Errorf("unknown category %q", id)
		}
		selected[id] = true
	}
	except := make(map[string]bool)
	for _, category := range simslim.Categories {
		if !selected[category.ID] {
			except[category.ID] = true
		}
	}
	keep := make(map[string]bool, len(preservedServiceIDs))
	slimmable := simslim.SlimmableSet()
	for _, label := range preservedServiceIDs {
		if !slimmable[label] {
			return nil, fmt.Errorf("preserved service %q is absent from pinned SimSlim", label)
		}
		keep[label] = true
	}
	return sortedKeys(simslim.Profile{ExceptCategories: except, Keep: keep}.Desired()), nil
}

// UpstreamProfileForDesired converts a previously checkpointed target
// into SimSlim's public profile type without reproducing its mutation engine.
func UpstreamProfileForDesired(desired []string) (simslim.Profile, error) {
	slimmable := simslim.SlimmableSet()
	wanted := make(map[string]bool, len(desired))
	for _, label := range desired {
		if !slimmable[label] {
			return simslim.Profile{}, fmt.Errorf("service %q is not slimmable in pinned SimSlim", label)
		}
		if wanted[label] {
			return simslim.Profile{}, fmt.Errorf("service %q is duplicated", label)
		}
		wanted[label] = true
	}
	keep := make(map[string]bool, len(slimmable)-len(wanted))
	for label := range slimmable {
		if !wanted[label] {
			keep[label] = true
		}
	}
	return simslim.Profile{Keep: keep}, nil
}

func categoryIDs() []string {
	ids := make([]string, 0, len(simslim.Categories))
	for _, category := range simslim.Categories {
		ids = append(ids, category.ID)
	}
	return ids
}

func sortedKeys(set map[string]bool) []string {
	keys := make([]string, 0, len(set))
	for key, included := range set {
		if included {
			keys = append(keys, key)
		}
	}
	sort.Strings(keys)
	return keys
}
