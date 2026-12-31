package core

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"time"

	"github.com/akfaiz/carryover/internal/app/appdir"
	"github.com/akfaiz/carryover/internal/cloudsync/cloud"
	"github.com/akfaiz/carryover/internal/cloudsync/syncer"
	"github.com/akfaiz/carryover/internal/library"
	"github.com/akfaiz/carryover/internal/stores/steam"
	"github.com/akfaiz/carryover/internal/stores/steamstore"
)

// Desktop pairing is opt-in on *each* machine. Never pair by app name or by
// assuming shortcut IDs match across PCs. The cloud catalog carries the peer's
// last confirmed installation, but cannot by itself grant local permission.
var ErrNotPaired = errors.New("both installations must approve this game with steam-pair")

func binding(g library.Game, device string) string {
	d := g.Devices[device]
	d.UpdatedAt, d.PairBinding, d.DeviceName = time.Time{}, "", ""
	d.LastEmulator, d.Emulators = "", nil
	data, _ := json.Marshal([]any{g.ID, g.StoreAppID, g.Slots, device, d})
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

func (c *Core) approvalPath(id string) string {
	return filepath.Join(c.Dirs.StateDir(), fmt.Sprintf("pair-%x.json", sha256.Sum256([]byte(id))))
}

func isShortcut(id string) bool {
	n, err := strconv.ParseUint(id, 10, 32)
	return err == nil && n >= 1<<31
}

func regular(path string) bool {
	fi, err := os.Stat(strings.Trim(path, "\""))
	return err == nil && fi.Mode().IsRegular()
}

func steamLibraryPath(path string) bool {
	s := strings.ToLower(strings.ReplaceAll(filepath.Clean(path), "\\", "/")) + "/"
	return strings.Contains(s, "/steamapps/common/") || strings.Contains(s, "/steamapps/compatdata/")
}

// Require the matching local shortcut and installed executable. An existing
// launcher can represent multiple games, so the arguments matter too.
func (c *Core) installedSteamEntry(g library.Game, id string) error {
	d := g.Devices[c.DeviceID()]
	root := c.SteamRoot()
	if root == "" || !steamstore.ValidAppID(id) || id == "0" || (d.SteamAppID != "" && d.SteamAppID != id) {
		return ErrNotPaired
	}
	if !isShortcut(id) {
		if g.StoreAppID != id {
			return ErrNotPaired
		}
		for _, a := range steam.InstalledApps(root) {
			if a.AppID != id || a.InstallDir == "" {
				continue
			}
			if fi, err := os.Stat(a.InstallDir); err == nil && fi.IsDir() {
				users, err := steam.Users(root)
				if err != nil {
					return err
				}
				for _, u := range users {
					cache := filepath.Join(root, "userdata", u.ID, id, "remotecache.vdf")
					if _, err := os.Stat(cache); !errors.Is(err, os.ErrNotExist) {
						return errors.New("Steam Cloud metadata found or inaccessible")
					}
				}
				return nil
			}
		}
		return ErrNotPaired
	}
	if g.StoreAppID != "" {
		return errors.New("shortcut also has a Steam store identity, refusing ambiguous ownership")
	}
	exe, err := c.PathContext(g).Expand(d.Exe)
	if err != nil || !regular(exe) || steamLibraryPath(exe) {
		return ErrNotPaired
	}
	if resolved, err := filepath.EvalSymlinks(exe); err != nil || steamLibraryPath(resolved) {
		return ErrNotPaired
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
		for _, sc := range shortcuts {
			if strconv.FormatUint(uint64(sc.AppID), 10) != id || !regular(sc.Exe) {
				continue
			}
			path := filepath.Clean(strings.Trim(sc.Exe, "\""))
			options := strings.TrimSpace(sc.LaunchOptions)
			if path == filepath.Clean(exe) {
				if options == strings.TrimSpace(d.Args) {
					return nil
				}
				if wrap, err := SteamWrapLaunchOptions(g.ID); err == nil && options == strings.TrimSpace(wrap+" "+d.Args) {
					return nil
				}
			}
			if self, err := SelfExecutable(); err == nil && path == filepath.Clean(self) && options == "run "+g.ID {
				return nil
			}
		}
	}
	return ErrNotPaired
}

func (c *Core) checkSteamPair(g library.Game, profile string, job syncer.Job) (string, error) {
	me := c.DeviceID()
	d := g.Devices[me]
	peer := g.Devices[d.PairWith]
	if profile != "" || g.Deleted || d.PairWith == "" || d.PairWith == me || peer.PairWith != me ||
		d.PairBinding != binding(g, me) || peer.PairBinding != binding(g, d.PairWith) ||
		!c.validPlatforms(d.PairWith) || !steamstore.ValidAppID(peer.PairAppID) ||
		(isShortcut(d.PairAppID) && !isShortcut(peer.PairAppID)) ||
		(!isShortcut(d.PairAppID) && peer.PairAppID != d.PairAppID) {
		return "", ErrNotPaired
	}
	var allowed string
	if _, err := appdir.ReadJSON(c.approvalPath(g.ID), &allowed); err != nil || allowed != d.PairBinding {
		return "", ErrNotPaired
	}
	for _, slot := range job.Slots {
		if len(slot.Filters.Include) == 0 || peer.Paths[slot.Key] == "" {
			return "", errors.New("pair requires selected save files and both save locations")
		}
		// An offline share or unmounted drive must not look like a user
		// deleting every save. Re-check at apply time as well as at launch.
		if info, err := os.Stat(slot.LocalPath); err != nil || !info.IsDir() {
			return "", errors.New("paired save folder unavailable")
		}
		if strings.EqualFold(strings.ReplaceAll(peer.Paths[slot.Key], "\\", "/"), strings.ReplaceAll(d.Paths[slot.Key], "\\", "/")) && filepath.IsAbs(d.Paths[slot.Key]) {
			return "", errors.New("both devices target the same absolute save path")
		}
	}
	if err := c.installedSteamEntry(g, d.PairAppID); err != nil {
		return "", err
	}
	return d.PairAppID, nil
}

func (c *Core) validPlatforms(peer string) bool {
	a, b := c.Library.DevicePlatform(c.DeviceID()), c.Library.DevicePlatform(peer)
	return a == "windows" && b == "linux" || a == "linux" && b == "windows"
}

// PairGame publishes an installation attestation only after the owner selects
// this device's actual Steam entry. It never transfers saves or edits Steam.
func (c *Core) PairGame(ctx context.Context, name, peerID, appID string, confirmed bool) error {
	if !c.CloudConfigured() || !c.Settings.Get().SyncLibrary {
		return errors.New("set up a shared Carryover catalog on both devices first")
	}
	if err := c.SyncCatalog(ctx); err != nil {
		return err
	}
	g, err := c.Library.Find(name)
	if err != nil {
		return err
	}
	me := c.DeviceID()
	d, ok := g.Device(me)
	if !ok || !c.validPlatforms(peerID) || len(g.Slots) == 0 {
		return ErrNotPaired
	}
	if _, active := c.readSession(g.ID); active {
		return ErrPlaying
	}
	for _, slot := range g.Slots {
		if len(slot.Include) == 0 || strings.TrimSpace(d.Paths[slot.Key]) == "" {
			return errors.New("select save files with Include only and set a local path before pairing")
		}
		path, err := c.PathContext(g).Expand(d.Paths[slot.Key])
		if err != nil {
			return err
		}
		if info, err := os.Stat(path); err != nil || !info.IsDir() {
			return errors.New("paired save folder unavailable")
		}
	}
	if err := c.installedSteamEntry(g, appID); err != nil {
		return err
	}
	if !isShortcut(appID) {
		if !confirmed {
			return errors.New("verify the game lacks Steam Cloud on both platforms, then add --verified-no-cloud")
		}
		if err := steamstore.RequireNoCloud(ctx, appID); err != nil {
			return err
		}
	}
	d.PairWith, d.PairAppID = peerID, appID
	g.Devices[me] = d
	d.PairBinding = binding(g, me)
	if _, err = c.Library.UpdateDevice(g.ID, me, func(dev *library.DeviceConfig) { *dev = d }); err != nil {
		return err
	}
	if err := appdir.WriteJSONAtomic(c.approvalPath(g.ID), d.PairBinding); err != nil {
		return err
	}
	return c.SyncCatalog(ctx)
}

func (c *Core) UnpairGame(ctx context.Context, name string) error {
	g, err := c.Library.Find(name)
	if err != nil {
		return err
	}
	if err := os.Remove(c.approvalPath(g.ID)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if _, err = c.Library.UpdateDevice(g.ID, c.DeviceID(), func(d *library.DeviceConfig) {
		d.PairWith, d.PairAppID, d.PairBinding = "", "", ""
	}); err != nil {
		return err
	}
	return c.SyncCatalog(ctx)
}

// Re-read the cloud catalog immediately before a mutation. A cached listing,
// an unpaired peer, or a path edited since the plan was made is insufficient.
func (c *Core) verifyPairForWrite(ctx context.Context, job syncer.Job) error {
	if !c.PairedSteam {
		return nil
	}
	if !c.Settings.Get().SyncLibrary || !c.CloudConfigured() {
		return ErrNotPaired
	}
	g, err := c.Library.Get(job.GameID)
	if err != nil {
		return err
	}
	id, err := c.checkSteamPair(g, "", job)
	if err != nil {
		return err
	}
	client, err := cloud.NewClient(c.Settings.Get().CloudBase())
	if err != nil {
		return err
	}
	var catalog library.Catalog
	found, err := client.ReadJSON(ctx, catalogPath, &catalog)
	if err != nil {
		return err
	}
	if !found || catalog.Version > library.CatalogVersion {
		return ErrNotPaired
	}
	for _, remote := range catalog.Games {
		if remote.ID != g.ID {
			continue
		}
		peer := g.Devices[c.DeviceID()].PairWith
		p := catalog.Devices[peer]
		if p.Platform != c.Library.DevicePlatform(peer) || (!p.ForgottenAt.IsZero() && !p.UpdatedAt.After(p.ForgottenAt)) {
			return ErrNotPaired
		}
		current, err := c.JobFor(remote, "")
		if err != nil || !reflect.DeepEqual(current, job) || remote.Devices[peer].PairBinding != g.Devices[peer].PairBinding {
			return ErrNotPaired
		}
		if !isShortcut(id) {
			return steamstore.RequireNoCloud(ctx, id)
		}
		return nil
	}
	return ErrNotPaired
}
