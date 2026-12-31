package core

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/akfaiz/carryover/internal/app/appdir"
	"github.com/akfaiz/carryover/internal/cloudsync/syncer"
	"github.com/akfaiz/carryover/internal/library"
	"github.com/akfaiz/carryover/internal/stores/steam"
)

const pairUser = "12345"
const pairPeer = "other-installation"

// Real shortcut serialization and real local rclone remote, all under t.TempDir.
// No installation, Store lookup, game launch or access to the user's Steam files.
func steamPairCandidate(t *testing.T) (*Core, string, string, string) {
	t.Helper()
	steamEnv(t)
	t.Setenv("APPIMAGE", "")
	c, id, saves, remote := newPlayable(t)
	c.PairedSteam = true
	exe := filepath.Join(t.TempDir(), "Native Port.exe")
	require.NoError(t, os.WriteFile(exe, []byte("test"), 0o755))
	g := mustFind(t, c, id)
	d := g.Devices[c.DeviceID()]
	d.Exe, d.Args, d.WorkDir = exe, "--profile one", filepath.Dir(exe)
	g.Devices[c.DeviceID()] = d
	g.Slots[0].Include = []string{"*.sav"}
	_, err := c.Library.Save(g, c.DeviceID())
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(saves, "controls.ini"), []byte("local"), 0o644))
	added, err := c.AddToSteam(id, pairUser, library.LaunchDirect)
	require.NoError(t, err)
	return c, id, added.AppID, remote
}

// Simulate the other OS publishing its own approval to the shared catalog.
// Its local shortcut ID and paths are intentionally different.
func approveSteamPair(t *testing.T) (*Core, syncer.Job, string) {
	t.Helper()
	other := map[string]string{"windows": "linux", "linux": "windows"}[runtime.GOOS]
	if other == "" {
		t.Skip("Steam pairing supports Windows and Linux")
	}
	ctx := context.Background()
	c, id, app, remote := steamPairCandidate(t)
	_, err := c.Library.RegisterDevice(pairPeer, "Peer", other, time.Now().UTC())
	require.NoError(t, err)
	require.NoError(t, c.PairGame(ctx, id, pairPeer, app, false))
	_, err = c.Job(mustFind(t, c, id))
	require.ErrorIs(t, err, ErrNotPaired, "local approval alone must not enable syncing")
	require.NoDirExists(t, filepath.Join(remote, "games", id))

	path := filepath.Join(remote, catalogPath)
	var cat library.Catalog
	found, err := appdir.ReadJSON(path, &cat)
	require.NoError(t, err)
	require.True(t, found)
	require.Len(t, cat.Games, 1)
	g := cat.Games[0]
	require.Equal(t, app, g.Devices[c.DeviceID()].PairAppID)
	peer := library.DeviceConfig{
		DeviceName: "Peer", LaunchMode: library.LaunchDirect, Exe: filepath.Join(t.TempDir(), "port"),
		Paths: map[string]string{"saves": t.TempDir()}, SteamAppID: "3210012345", UpdatedAt: time.Now().UTC(),
		PairWith: c.DeviceID(), PairAppID: "3210012345",
	}
	if app == peer.PairAppID {
		peer.PairAppID, peer.SteamAppID = "3210012346", "3210012346"
	}
	g.Devices[pairPeer] = peer
	peer.PairBinding = binding(g, pairPeer)
	g.Devices[pairPeer] = peer
	require.NoError(t, appdir.WriteJSONAtomic(path, cat))
	require.NoError(t, c.SyncCatalog(ctx))
	job := mustJob(t, c, id)
	require.NoError(t, c.verifyPairForWrite(ctx, job))
	return c, job, remote
}

func TestSteamPairPrerequisites(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "windows" {
		t.Skip("Steam pairing supports Windows and Linux")
	}
	c, id, app, remote := steamPairCandidate(t)
	ctx := context.Background()
	_, err := c.Library.RegisterDevice(pairPeer, "Peer", runtime.GOOS, time.Now().UTC())
	require.NoError(t, err)
	require.ErrorIs(t, c.PairGame(ctx, id, pairPeer, app, false), ErrNotPaired, "same platform")
	other := map[string]string{"windows": "linux", "linux": "windows"}[runtime.GOOS]
	_, err = c.Library.RegisterDevice(pairPeer, "Peer", other, time.Now().UTC())
	require.NoError(t, err)
	g := mustFind(t, c, id)
	g.Slots[0].Include = nil
	_, err = c.Library.Save(g, c.DeviceID())
	require.NoError(t, err)
	require.ErrorContains(t, c.PairGame(ctx, id, pairPeer, app, false), "Include")
	require.NoFileExists(t, c.approvalPath(id))
	require.NoDirExists(t, filepath.Join(remote, "games", id))
}

func TestSteamPairReciprocalApproval(t *testing.T) {
	c, job, remote := approveSteamPair(t)
	engine, err := c.Engine()
	require.NoError(t, err)
	_, action, err := engine.Sync(context.Background(), job, syncer.ResolveAuto)
	require.NoError(t, err)
	require.Equal(t, syncer.ActionPush, action)
	dest := filepath.Join(remote, "games", job.GameID, "current", "saves")
	require.FileExists(t, filepath.Join(dest, "a.sav.zst"))
	require.NoFileExists(t, filepath.Join(dest, "controls.ini.zst"))
}

func TestSteamPairInstalledShortcut(t *testing.T) {
	c, id, app, _ := steamPairCandidate(t)
	g := mustFind(t, c, id)
	require.NoError(t, c.installedSteamEntry(g, app))
	require.Error(t, c.installedSteamEntry(g, "0"))
	require.Error(t, c.installedSteamEntry(g, "123"))
	require.Error(t, c.installedSteamEntry(g, "4294967296"))
	g.StoreAppID = "123"
	require.Error(t, c.installedSteamEntry(g, app), "ambiguous Steam store ownership")
	g.StoreAppID = ""

	root := c.SteamRoot()
	shortcuts, err := steam.ListShortcuts(root, pairUser)
	require.NoError(t, err)
	require.Len(t, shortcuts, 1)
	sc := shortcuts[0]
	rewrite := func(s steam.Shortcut) {
		t.Helper()
		_, err := steam.UpsertShortcut(root, pairUser, s, func(existing steam.Shortcut) bool { return existing.AppID == s.AppID })
		require.NoError(t, err)
	}
	d := g.Devices[c.DeviceID()]
	sc.Exe = quote(d.Exe)
	sc.LaunchOptions = d.Args
	rewrite(sc)
	require.NoError(t, c.installedSteamEntry(g, app), "explicit non-Steam shortcut")
	sc.LaunchOptions = "--profile two"
	rewrite(sc)
	require.Error(t, c.installedSteamEntry(g, app), "same executable but another game profile")
	sc.LaunchOptions = "run " + id
	rewrite(sc)
	require.Error(t, c.installedSteamEntry(g, app), "a game executable is not the Carryover launcher")

	_, err = c.AddToSteam(id, pairUser, library.LaunchSteamWrap)
	require.NoError(t, err)
	require.NoError(t, c.installedSteamEntry(mustFind(t, c, id), app))
	shortcuts, err = steam.ListShortcuts(root, pairUser)
	require.NoError(t, err)
	require.Len(t, shortcuts, 1)
	sc = shortcuts[0]
	sc.LaunchOptions += " --different-game"
	rewrite(sc)
	require.Error(t, c.installedSteamEntry(mustFind(t, c, id), app), "wrapped shortcut arguments changed")

	sc.Exe, sc.LaunchOptions = quote(d.Exe), d.Args
	rewrite(sc)
	require.NoError(t, os.Remove(d.Exe))
	require.Error(t, c.installedSteamEntry(g, app), "missing executable")
}

func TestSteamPairRevokedAfterPlanning(t *testing.T) {
	for _, change := range []string{
		"unpair locally", "unpair remotely", "peer chose another device", "edit peer location",
		"replace local approval in catalog", "remove shortcut", "change planned path",
	} {
		t.Run(change, func(t *testing.T) {
			ctx := context.Background()
			c, job, remote := approveSteamPair(t)
			engine, err := c.Engine()
			require.NoError(t, err)
			plan, err := engine.Plan(ctx, job)
			require.NoError(t, err)
			switch change {
			case "unpair locally":
				require.NoError(t, c.UnpairGame(ctx, job.GameID))
				require.NoFileExists(t, c.approvalPath(job.GameID))
			case "remove shortcut":
				n, err := steam.RemoveShortcuts(c.SteamRoot(), pairUser, shortcutMatcher(job.GameID, ""))
				require.NoError(t, err)
				require.Equal(t, 1, n)
			case "change planned path":
				plan.Job.Slots[0].LocalPath = t.TempDir()
			default:
				// Do not merge this change into the local cache. Apply must fetch
				// the remote catalog again, even with an already validated plan.
				cat := c.Library.Catalog()
				g := cat.Games[0]
				d := g.Devices[pairPeer]
				switch change {
				case "unpair remotely":
					d.PairWith, d.PairBinding, d.PairAppID = "", "", ""
					g.Devices[pairPeer] = d
				case "peer chose another device":
					d.PairWith = "somewhere-else"
					g.Devices[pairPeer] = d
					d.PairBinding = binding(g, pairPeer)
					g.Devices[pairPeer] = d
				case "edit peer location":
					d.Paths["saves"] = t.TempDir()
				case "replace local approval in catalog":
					local := g.Devices[c.DeviceID()]
					local.Args = "--profile two"
					g.Devices[c.DeviceID()] = local
					local.PairBinding = binding(g, c.DeviceID())
					g.Devices[c.DeviceID()] = local
				}
				require.NoError(t, appdir.WriteJSONAtomic(filepath.Join(remote, catalogPath), cat))
				_ = mustJob(t, c, job.GameID)
			}
			action, err := engine.Apply(ctx, plan, syncer.ResolveAuto)
			require.ErrorIs(t, err, syncer.ErrIneligible)
			require.Equal(t, syncer.ActionNone, action)
			require.NoFileExists(t, filepath.Join(remote, "games", job.GameID, "manifest.json"))
		})
	}
}
