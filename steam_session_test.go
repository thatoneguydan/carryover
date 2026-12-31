package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/akfaiz/carryover/internal/app/appdir"
	"github.com/akfaiz/carryover/internal/app/msg"
	"github.com/akfaiz/carryover/internal/cloudsync/syncer"
	"github.com/akfaiz/carryover/internal/core"
	"github.com/akfaiz/carryover/internal/library"
	"github.com/akfaiz/carryover/services"
)

func testSteamSession(t *testing.T) *steamSession {
	t.Helper()
	return &steamSession{
		path:     filepath.Join(t.TempDir(), "steam-session.json"),
		gameID:   "fake-game",
		progress: steamProgress{AppID: "3123456789", State: "syncing"},
	}
}

func (s *steamSession) read(t *testing.T) steamProgress {
	t.Helper()
	var p steamProgress
	ok, err := appdir.ReadJSON(s.path, &p)
	require.NoError(t, err)
	require.True(t, ok)
	require.Equal(t, "3123456789", p.AppID)
	require.False(t, p.UpdatedAt.IsZero())
	return p
}

func TestSteamSessionHeartbeatAndUpload(t *testing.T) {
	s := testSteamSession(t)
	stop := s.watch(services.NewBus(), 20*time.Millisecond)
	require.Equal(t, "syncing", s.read(t).State)
	s.onStatus(services.Status{GameID: s.gameID, Phase: "playing"})
	start := s.read(t)
	require.Equal(t, "playing", start.State)
	require.Eventually(t, func() bool {
		var p steamProgress
		ok, err := appdir.ReadJSON(s.path, &p)
		return ok && err == nil && p.State == "playing" && p.UpdatedAt.After(start.UpdatedAt)
	}, 3*time.Second, 10*time.Millisecond)
	s.onStatus(services.Status{GameID: s.gameID, Phase: "sync"})
	require.Contains(t, s.read(t).Detail, "Uploading")
	s.onStatus(services.Status{GameID: s.gameID, Phase: "done", Msg: msg.SessionClosedSynced.Msg().Ptr()})
	stop()
	last := s.read(t)
	require.Equal(t, "synced", last.State)
	s.refresh()
	s.onStatus(services.Status{GameID: s.gameID, Phase: "playing"})
	require.Equal(t, last, s.read(t))
}

func TestSteamSessionNeverClaimsSyncOnError(t *testing.T) {
	s := testSteamSession(t)
	s.onStatus(services.Status{GameID: "other", Phase: "playing"})
	require.Equal(t, "no", s.ask(t.Context(), services.Prompt{ID: uuid.NewString(), GameID: "other", Kind: "lock"}, 0))
	require.NoFileExists(t, s.path)
	status := func(phase string, code msg.Def, unsent bool) {
		s.onStatus(services.Status{GameID: s.gameID, Phase: phase, Msg: code.Msg().Ptr(), NotUploaded: unsent, Message: "private path"})
	}
	status("done", msg.SessionClosedSynced, false)
	require.NotEqual(t, "synced", s.read(t).State, "no upload observed")
	status("done", msg.SessionCancelled, false)
	require.Equal(t, "pending", s.read(t).State)
	status("offline", msg.SessionOfflineNoSync, false)
	require.Equal(t, "offline", s.read(t).State)
	status("sync", msg.SessionUploading, false)
	for _, c := range []struct {
		definition msg.Def
		expected   string
	}{
		{msg.SessionClosedOffline, "offline"},
		{msg.SessionClosedConflict, "conflict"},
		{msg.SessionClosedCancelled, "pending"},
		{msg.SessionClosedSynced, "pending"},
	} {
		status("done", c.definition, true)
		require.Equal(t, c.expected, s.read(t).State)
	}
	status("error", msg.SessionAborted, false)
	require.Equal(t, "error", s.read(t).State)
	b, err := os.ReadFile(s.path)
	require.NoError(t, err)
	require.NotContains(t, string(b), "private path")
}

func TestSteamSessionRequiresExplicitLocalPair(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("APPDATA", dir)
	t.Setenv("XDG_CONFIG_HOME", dir)
	t.Setenv("LOCALAPPDATA", t.TempDir())
	t.Setenv("CARRYOVER_STEAM_ROOT", t.TempDir())
	t.Setenv(appdir.EnvHome, filepath.Join(dir, "Carryover Paired"))
	t.Setenv("SteamTenfoot", "0")
	c, err := core.New()
	require.NoError(t, err)
	c.PairedSteam = true
	settings := c.Settings.Get()
	settings.Remote = "testlocal"
	require.NoError(t, c.Settings.Update(settings))
	g, err := c.Library.Save(library.Game{Name: "Unapproved", Slots: []library.SaveSlot{{Key: "saves", Include: []string{"*.sav"}}}, Devices: map[string]library.DeviceConfig{
		c.DeviceID(): {PairAppID: "3123456789", Paths: map[string]string{"saves": t.TempDir()}},
	}}, c.DeviceID())
	require.NoError(t, err)
	for _, appID := range []string{"", "3123456788", "3123456789"} {
		t.Setenv("CARRYOVER_STEAM_APPID", appID)
		require.Nil(t, newSteamSession(c, g.ID, core.RunOptions{}))
	}
	require.NoFileExists(t, filepath.Join(os.Getenv("LOCALAPPDATA"), "Carryover", "steam-session.json"))
}

func steamTestPrompt(s *steamSession, kind string) services.Prompt {
	now := time.Now().UTC()
	return services.Prompt{GameID: s.gameID, ID: uuid.NewString(), Kind: kind, BeforePlay: true,
		Error: "private path", GameName: "private title",
		Lock: &syncer.Lock{Device: "private device", SessionID: "private session", Since: now, DeviceName: "Test\x00 Deck\u202e"},
		Conflict: &services.ConflictInfo{
			Local:  syncer.Summary{Bytes: 20, Files: 1, Newest: now},
			Remote: syncer.Summary{Bytes: 30, Files: 2, DeviceName: "Deck\n", Newest: now},
		},
	}
}

func TestSteamSessionPromptReplies(t *testing.T) {
	for _, tt := range []struct {
		kind, state, reply, want string
	}{
		{"lock", "pending", "yes", "yes"},
		{"lock", "pending", "no", "no"},
		{"lock", "pending", "yes\n", "no"},
		{"lock", "pending", "local", "no"},
		{"syncError", "error", "yes", "yes"},
		{"syncError", "error", "no", "no"},
		{"conflict", "conflict", "local", "local"},
		{"conflict", "conflict", "cloud", "cloud"},
		{"conflict", "conflict", "skip", "skip"},
		{"conflict", "conflict", "yes", "skip"},
	} {
		t.Run(tt.kind+"-"+tt.reply, func(t *testing.T) {
			t.Parallel()
			s := testSteamSession(t)
			p := steamTestPrompt(s, tt.kind)
			done := make(chan string, 1)
			go func() { done <- s.ask(t.Context(), p, 5*time.Second) }()
			require.Eventually(t, func() bool {
				var v steamProgress
				ok, err := appdir.ReadJSON(s.path, &v)
				return ok && err == nil && v.Prompt != nil
			}, 3*time.Second, 10*time.Millisecond)
			s.refresh()
			v := s.read(t)
			require.Equal(t, tt.state, v.State)
			require.Equal(t, p.ID, v.Prompt.ID)
			require.True(t, v.Prompt.BeforePlay)
			require.True(t, v.Prompt.ExpiresAt.After(v.UpdatedAt))
			if p.Kind == "lock" {
				require.Equal(t, "Test Deck", v.Prompt.Device)
				require.Equal(t, p.Lock.Since, *v.Prompt.Since)
			}
			if p.Kind == "conflict" {
				require.Equal(t, int64(20), v.Prompt.Local.Bytes)
				require.Equal(t, 2, v.Prompt.Cloud.Files)
				require.Equal(t, "Deck", v.Prompt.Cloud.Device)
			}
			b, err := os.ReadFile(s.path)
			require.NoError(t, err)
			require.NotContains(t, string(b), "private")
			answer := filepath.Join(filepath.Dir(s.path), "steam-answer-"+p.ID+".txt")
			require.NoError(t, os.WriteFile(answer, []byte(tt.reply), 0600))
			require.Equal(t, tt.want, <-done)
			require.NoFileExists(t, answer)
			require.Nil(t, s.read(t).Prompt)
		})
	}
}

func TestSteamSessionNoReplyOrInvalidPrompt(t *testing.T) {
	s := testSteamSession(t)
	p := steamTestPrompt(s, "conflict")
	require.Equal(t, "skip", s.ask(t.Context(), p, 10*time.Millisecond))
	require.Nil(t, s.read(t).Prompt)
	require.Contains(t, s.read(t).Detail, "cancelled")
	p.ID = "../reply"
	require.Equal(t, "skip", s.ask(t.Context(), p, time.Hour))
	p = steamTestPrompt(s, "lock")
	path := filepath.Join(filepath.Dir(s.path), "steam-answer-"+p.ID+".txt")
	require.NoError(t, os.WriteFile(path, []byte("yes"), 0600))
	require.Equal(t, "no", s.ask(t.Context(), p, time.Hour))
	require.FileExists(t, path)
	p.ID = strings.ToUpper("abcdef00-2345-4567-89ab-111111111111")
	require.Equal(t, "no", s.ask(t.Context(), p, time.Hour))
	p = steamTestPrompt(s, "syncError")
	p.BeforePlay = false
	require.Equal(t, "no", s.ask(t.Context(), p, time.Hour))
	p.BeforePlay = true
	ctx, cancel := context.WithCancel(t.Context())
	time.AfterFunc(30*time.Millisecond, cancel)
	defer cancel()
	require.Equal(t, "no", s.ask(ctx, p, time.Second))
	require.Nil(t, s.read(t).Prompt)
}

func TestSteamSessionRejectsUnsafeReplyFiles(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "reply.txt")
	require.NoError(t, os.WriteFile(path, nil, 0600))
	_, ready := readSteamAnswer(path)
	require.False(t, ready)
	require.NoError(t, os.WriteFile(path, []byte("yes yes"), 0600))
	a, ready := readSteamAnswer(path)
	require.True(t, ready)
	require.Empty(t, a)
	require.NoError(t, os.WriteFile(path, []byte("yes"), 0600))
	if err := os.Symlink(path, filepath.Join(dir, "sym")); err == nil {
		a, _ = readSteamAnswer(filepath.Join(dir, "sym"))
		require.Empty(t, a)
	}
	t.Run("hardlink", func(t *testing.T) {
		if err := os.Link(path, filepath.Join(dir, "hard")); err != nil {
			t.Skipf("test filesystem does not permit hardlinks: %v", err)
		}
		a, _ := readSteamAnswer(path)
		require.Empty(t, a)
		require.FileExists(t, path)
	})
}

func TestSteamSessionTransferIsNotFinalStatus(t *testing.T) {
	s := testSteamSession(t)
	s.onStatus(services.Status{GameID: s.gameID, Phase: "sync", BeforePlay: true})
	s.onTransfer(syncer.Event{GameID: "other", Phase: "download"})
	require.Contains(t, s.read(t).Detail, "Checking")
	s.onTransfer(syncer.Event{GameID: s.gameID, Phase: "download", Message: "private path"})
	require.Equal(t, "Downloading saves…", s.read(t).Detail)
	s.onTransfer(syncer.Event{GameID: s.gameID, Phase: "upload"})
	require.Equal(t, "Uploading saves…", s.read(t).Detail)
	require.False(t, s.postPlay)
	s.onStatus(services.Status{GameID: s.gameID, Phase: "done", Msg: msg.SessionCancelled.Msg().Ptr()})
	s.onTransfer(syncer.Event{GameID: s.gameID, Phase: "upload"})
	require.Equal(t, "pending", s.read(t).State)
}

func TestSteamSessionSecondLaunchCannotReplacePrompt(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("APPDATA", dir)
	t.Setenv("XDG_CONFIG_HOME", dir)
	t.Setenv("LOCALAPPDATA", dir)
	t.Setenv(steamAppEnv, "3123456789")
	t.Setenv(appdir.EnvHome, filepath.Join(dir, "Carryover Paired"))
	c, err := core.New()
	require.NoError(t, err)
	lock, err := syncer.AcquireLocalLock(c.Dirs.StateDir(), "steam-display")
	require.NoError(t, err)
	defer lock.Release()
	path := steamSessionFile(c)
	if path == "" {
		t.Skip("Steam display unsupported on this platform")
	}
	initial := steamProgress{AppID: "3123456789", State: "pending", Prompt: &steamPrompt{ID: uuid.NewString()}}
	require.NoError(t, appdir.WriteJSONAtomic(path, initial))
	require.Equal(t, 1, runSteamSession(c, "other", core.RunOptions{}))
	var after steamProgress
	found, err := appdir.ReadJSON(path, &after)
	require.NoError(t, err)
	require.True(t, found)
	require.Equal(t, initial, after)
	lock.Release()
	require.Equal(t, 1, runSteamSession(c, "other", core.RunOptions{}))
	found, err = appdir.ReadJSON(path, &after)
	require.NoError(t, err)
	require.True(t, found)
	require.Equal(t, "error", after.State)
}
