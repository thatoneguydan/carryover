package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"syscall"
	"time"

	"github.com/akfaiz/carryover/internal/app/appdir"
	"github.com/akfaiz/carryover/internal/core"
	"github.com/akfaiz/carryover/internal/stores/steam"
)

// Keep desktop policy at the application boundary. The mobile library and
// upstream users' configurations remain independent.
var pairedDesktop bool

func defaultPairedHome() string {
	base, err := os.UserConfigDir()
	if err != nil {
		return ""
	}
	return filepath.Join(base, "Carryover Paired")
}

func configureDesktop() {
	pairedDesktop = true
	if os.Getenv(appdir.EnvHome) == "" {
		home := defaultPairedHome()
		if home == "" {
			startupFailed(errors.New("unable to locate paired settings"))
		}
		if err := os.Setenv(appdir.EnvHome, home); err != nil {
			startupFailed(err)
		}
	}
	dirs, err := appdir.Resolve()
	if err != nil {
		startupFailed(err)
	}
	if _, err := os.Stat(dirs.SettingsFile()); errors.Is(err, os.ErrNotExist) {
		settings, err := appdir.OpenSettings(dirs.SettingsFile())
		if err != nil {
			startupFailed(err)
		}
		s := settings.Get()
		s.RemoteRoot = "Carryover Paired"
		s.BackupRetention = 10
		s.CoversLocalOnly = true
		s.NoUpdateCheck = true
		if err := settings.Update(s); err != nil {
			startupFailed(err)
		}
	}
}

func steamStatusPath(c *core.Core) string {
	if local := os.Getenv("LOCALAPPDATA"); runtime.GOOS == "windows" && local != "" && c.Dirs.Root == defaultPairedHome() {
		return filepath.Join(local, "Carryover", "steam-status.json")
	}
	return filepath.Join(c.Dirs.Root, "steam-status.json")
}

func steamInventory(c *core.Core) error {
	fmt.Printf("This device\t%s\t%s\t%s\n", c.DeviceID(), c.Platform(), c.Settings.Get().DeviceName)
	for id, d := range c.Library.Catalog().Devices {
		if id != c.DeviceID() && d.UpdatedAt.After(d.ForgottenAt) {
			fmt.Printf("Peer\t%s\t%s\t%s\n", id, d.Platform, d.Name)
		}
	}
	root := c.SteamRoot()
	if root == "" {
		return errors.New("Steam installation not found")
	}
	users, err := steam.Users(root)
	if err != nil {
		return err
	}
	for _, u := range users {
		shortcuts, err := steam.ListShortcuts(root, u.ID)
		if err != nil {
			return err
		}
		for _, s := range shortcuts {
			fmt.Printf("Shortcut\t%d\t%s\n", s.AppID, s.AppName)
		}
	}
	return nil
}

func steamCommand(args []string) int {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	c := openCore()
	cmd, args := args[0], args[1:]
	var err error
	switch {
	case cmd == "steam-inventory" && len(args) == 0:
		err = steamInventory(c)
	case cmd == "steam-refresh" && len(args) == 0:
		if !c.CloudConfigured() || !c.Settings.Get().SyncLibrary {
			err = errors.New("set up a shared catalog first")
		} else {
			err = c.SyncCatalog(ctx)
		}
	case cmd == "steam-pair" && (len(args) == 3 || len(args) == 4 && args[3] == "--verified-no-cloud"):
		err = c.PairGame(ctx, args[0], args[1], args[2], len(args) == 4)
		if err == nil {
			fmt.Println("Local approval recorded. Both installations must approve before sync can start.")
		}
	case cmd == "steam-unpair" && len(args) == 1:
		err = c.UnpairGame(ctx, args[0])
	case cmd == "steam-status" && (len(args) == 0 || len(args) == 1 && args[0] == "--watch"):
		err = watchSteamStatus(ctx, c, len(args) == 1)
	case cmd == "steam-pending" && len(args) == 1, cmd == "steam-retire" && len(args) == 4 && args[3] == "--confirm-lost-device":
		err = managePending(ctx, c, args)
	default:
		_, _ = os.Stderr.WriteString(usage)
		return 2
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	return 0
}

func managePending(ctx context.Context, c *core.Core, args []string) error {
	g, err := c.Library.Find(args[0])
	if err != nil {
		return err
	}
	job, err := c.Job(g)
	if err != nil {
		return err
	}
	eng, err := c.Engine()
	if err != nil {
		return err
	}
	if len(args) == 4 {
		return eng.RetireSession(ctx, job, args[1], args[2])
	}
	pending, err := eng.PendingSessions(ctx, job.GameID)
	if err != nil {
		return err
	}
	for _, p := range pending {
		fmt.Printf("%s\t%s\t%s\t%s\n", p.Device, p.SessionID, p.Since.Format(time.RFC3339), p.DeviceName)
	}
	return nil
}

func watchSteamStatus(ctx context.Context, c *core.Core, watch bool) error {
	path := steamStatusPath(c)
	for {
		check, cancel := context.WithTimeout(ctx, 45*time.Second)
		report := c.SteamStatus(check)
		cancel()
		err := appdir.WriteJSONAtomic(path, report)
		if !watch {
			if err == nil {
				fmt.Printf("%d game(s) checked. %s\n", len(report.Games), path)
			}
			return err
		}
		if err != nil {
			log.Printf("steam-status: %v", err)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(time.Minute):
		}
		// Pick up pair/unpair decisions made by a separate process.
		c, err = core.New()
		if err != nil {
			return err
		}
		c.PairedSteam = true
	}
}
