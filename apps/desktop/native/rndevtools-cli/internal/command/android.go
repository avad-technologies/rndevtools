package command

import (
	"errors"
	"regexp"
	"strconv"
	"strings"
	"unicode"
)

var (
	avdNamePattern        = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$`)
	emulatorSerialPattern = regexp.MustCompile(`^emulator-([1-9][0-9]{3,4})$`)
)

// The desktop resolves the exact serial against its live emulator inventory.
// Validate the shape here as well so malformed selectors never reach it.
type androidCommand struct {
	Kind         string   `json:"kind"`
	Operation    string   `json:"operation"`
	AVD          *string  `json:"avd,omitempty"`
	Serial       *string  `json:"serial,omitempty"`
	WorktreePath *string  `json:"worktreePath,omitempty"`
	APKPath      *string  `json:"apkPath,omitempty"`
	Launch       *bool    `json:"launch,omitempty"`
	Restart      *bool    `json:"restart,omitempty"`
	InputKind    *string  `json:"inputKind,omitempty"`
	X            *float64 `json:"x,omitempty"`
	Y            *float64 `json:"y,omitempty"`
	FromX        *float64 `json:"fromX,omitempty"`
	FromY        *float64 `json:"fromY,omitempty"`
	ToX          *float64 `json:"toX,omitempty"`
	ToY          *float64 `json:"toY,omitempty"`
	DurationMs   *int     `json:"durationMs,omitempty"`
}

func validAndroidPath(path string) bool {
	return validAbsolutePath(path) && strings.IndexFunc(path, unicode.IsControl) == -1
}

func (c androidCommand) validate() error {
	if c.AVD != nil && (!oneOf(c.Operation, "boot", "up") || !avdNamePattern.MatchString(*c.AVD)) {
		return errors.New("use an AVD name from ls for boot or up only")
	}
	if c.Serial != nil {
		matches := emulatorSerialPattern.FindStringSubmatch(*c.Serial)
		if matches == nil {
			return errors.New("use an emulator serial from ls, e.g. emulator-5554")
		}
		port, _ := strconv.Atoi(matches[1])
		if port > 65535 {
			return errors.New("emulator serial port exceeds 65535")
		}
	}
	if c.WorktreePath != nil && (!oneOf(c.Operation, "up", "launch", "status", "down") || !validAndroidPath(*c.WorktreePath)) {
		return errors.New("use an absolute worktree path for up, status, launch, or down only")
	}
	if c.APKPath != nil && c.Operation != "install" {
		return errors.New("only install accepts an APK path")
	}
	if c.Launch != nil && c.Operation != "up" {
		return errors.New("only up accepts launch")
	}
	if err := validateLaneRestart(c.Operation, c.Restart, c.Launch); err != nil {
		return err
	}
	switch c.Operation {
	case "ls":
		if c.Serial != nil {
			return errors.New("ls takes no options")
		}
	case "boot":
		if c.AVD == nil || c.Serial != nil {
			return errors.New("boot requires just an AVD name")
		}
	case "up":
		if c.WorktreePath == nil || (c.AVD != nil && c.Serial != nil) {
			return errors.New("up requires a worktree and at most one of avd or serial")
		}
	case "status", "launch", "down":
		if (c.WorktreePath == nil) == (c.Serial == nil) {
			return errors.New("status, launch, and down require exactly one of worktree or serial")
		}
	case "install", "shutdown", "capture", "input":
		if c.Serial == nil {
			return errors.New("install, shutdown, capture, and input require an explicit emulator serial")
		}
		if c.Operation == "install" && (c.APKPath == nil || !validAndroidPath(*c.APKPath) || !strings.HasSuffix(strings.ToLower(*c.APKPath), ".apk")) {
			return errors.New("install requires an absolute .apk path")
		}
	default:
		return errors.New("android operation must be ls, boot, shutdown, up, status, launch, down, install, capture, or input")
	}
	return c.validateInput()
}

func (c androidCommand) validateInput() error {
	tap := c.X != nil || c.Y != nil
	swipe := c.FromX != nil || c.FromY != nil || c.ToX != nil || c.ToY != nil || c.DurationMs != nil
	if c.Operation != "input" {
		if c.InputKind != nil || tap || swipe {
			return errors.New("only input accepts a gesture, coordinates, or duration")
		}
		return nil
	}
	if c.InputKind == nil || !oneOf(*c.InputKind, "tap", "swipe", "back", "home") {
		return errors.New("input requires kind tap, swipe, back, or home")
	}
	switch *c.InputKind {
	case "tap":
		if swipe || !ratioOK(c.X) || !ratioOK(c.Y) {
			return errors.New("tap takes only x and y ratios in 0..1")
		}
	case "swipe":
		if tap || !ratioOK(c.FromX) || !ratioOK(c.FromY) || !ratioOK(c.ToX) || !ratioOK(c.ToY) {
			return errors.New("swipe requires from-x, from-y, to-x, and to-y ratios in 0..1")
		}
		if c.DurationMs != nil && (*c.DurationMs < 50 || *c.DurationMs > 5000) {
			return errors.New("swipe duration-ms must be in 50..5000")
		}
	case "home", "back":
		if tap || swipe {
			return errors.New("home and back take no coordinates or duration")
		}
	}
	return nil
}
