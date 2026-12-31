package core

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/akfaiz/carryover/internal/cloudsync/syncer"
	"github.com/akfaiz/carryover/internal/library"
)

type lockAnswer struct {
	recordUI
	allow  bool
	warned []string
}

func (u *lockAnswer) ConfirmLock(_ context.Context, _ library.Game, l *syncer.Lock) bool {
	u.warned = append(u.warned, l.DeviceName)
	return u.allow
}

func secondEngine(t *testing.T, c *Core) *syncer.Engine {
	t.Helper()
	e, err := c.Engine()
	require.NoError(t, err)
	e.Device = syncer.Device{ID: "deck", Name: "Deck"}
	e.States = &syncer.StateStore{Dir: t.TempDir()}
	return e
}

func TestLockWarningPrecedesSyncAndOverrideDefersWrites(t *testing.T) {
	ctx := context.Background()
	c, id, saves, cloudDir := newPlayable(t)
	other := secondEngine(t, c)
	job := mustJob(t, c, id)
	pending := other.NewSession(job, nil)
	pending.Since = pending.Since.Add(-48 * time.Hour)
	require.NoError(t, other.PublishSession(ctx, id, pending))
	ui := &lockAnswer{}
	_, err := c.Play(ctx, id, RunOptions{}, ui)
	require.ErrorIs(t, err, ErrCancelled)
	require.Equal(t, []string{"Deck"}, ui.warned)
	require.NoFileExists(t, filepath.Join(saves, "launched.txt"))
	require.NoFileExists(t, filepath.Join(cloudDir, "games", id, "manifest.json"))
	require.NoFileExists(t, c.sessionMarkerPath(id))
	ui.allow = true
	result, err := c.Play(ctx, id, RunOptions{}, ui)
	require.NoError(t, err)
	require.Equal(t, syncer.ActionNone, result.PreAction)
	require.ErrorIs(t, result.PostError, syncer.ErrPending)
	require.FileExists(t, filepath.Join(saves, "launched.txt"))
	require.NoFileExists(t, filepath.Join(cloudDir, "games", id, "manifest.json"))
	own, err := c.Engine()
	require.NoError(t, err)
	waiting, err := own.PendingSessions(ctx, id)
	require.NoError(t, err)
	require.Equal(t, []syncer.Lock{pending}, waiting)
	require.NoError(t, other.CheckPending(ctx, id), "original owner cannot finish")
	ours, err := other.PendingSessions(ctx, id)
	require.NoError(t, err)
	require.Len(t, ours, 1)
	require.Equal(t, []string{pending.SessionID}, ours[0].WaitFor)
}

func TestOfflineLaunchRequiresConsent(t *testing.T) {
	c, id, saves, cloudDir := newPlayable(t)
	network(t, c, false)
	_, err := c.Play(context.Background(), id, RunOptions{}, HeadlessUI{})
	require.ErrorIs(t, err, ErrCancelled)
	require.NoFileExists(t, filepath.Join(saves, "launched.txt"))
	require.NoFileExists(t, c.sessionMarkerPath(id))
	require.NoDirExists(t, filepath.Join(cloudDir, "games", id))
}

func TestCancelledUploadSurvivesWatcherAndRecovery(t *testing.T) {
	c, id, _, _ := newPlayable(t)
	ctx := context.Background()
	result, err := c.Play(ctx, id, RunOptions{}, &cancelUI{cancelAt: 2})
	require.NoError(t, err)
	require.ErrorIs(t, result.PostError, ErrCancelled)
	done, _, err := c.FinishSession(ctx, id, 0)
	require.NoError(t, err)
	require.False(t, done)
	n, err := c.RecoverSessions(ctx)
	require.NoError(t, err)
	require.Zero(t, n)
	other := secondEngine(t, c)
	require.ErrorIs(t, other.CheckPending(ctx, id), syncer.ErrPending)
	eng, err := c.Engine()
	require.NoError(t, err)
	_, action, err := eng.Sync(ctx, mustJob(t, c, id), syncer.ResolveAuto)
	require.NoError(t, err)
	require.Equal(t, syncer.ActionPush, action)
	require.NoFileExists(t, c.sessionMarkerPath(id), "manual sync left a postponed marker")
	require.NoError(t, other.CheckPending(ctx, id))
}

func TestUnsentAfterSleepStaysVisibleUntilRecovery(t *testing.T) {
	c, id, _, cloudDir := newPlayable(t)
	ctx := context.Background()
	online := network(t, c, true)
	other := secondEngine(t, c)
	ui := &recordUI{onRunning: func(running bool) {
		if running {
			require.ErrorIs(t, other.CheckPending(ctx, id), syncer.ErrPending, "game started without durable warning")
			online.Store(false)
		}
	}}
	result, err := c.Play(ctx, id, RunOptions{}, ui)
	require.NoError(t, err)
	require.ErrorIs(t, result.PostError, ErrOffline)
	c.probe = func(context.Context) error { return errors.New("service unavailable") }
	_, err = c.RecoverSessions(ctx)
	require.Error(t, err)
	require.ErrorIs(t, other.CheckPending(ctx, id), syncer.ErrPending)
	c.probe = nil
	n, err := c.RecoverSessions(ctx)
	require.NoError(t, err)
	require.Equal(t, 1, n)
	require.FileExists(t, filepath.Join(cloudDir, "games", id, "current", "saves", "launched.txt.zst"))
	require.NoFileExists(t, c.sessionMarkerPath(id))
	require.NoError(t, other.CheckPending(ctx, id))
}

func TestRecoveryDoesNotReleaseUnapprovedChanges(t *testing.T) {
	ctx := context.Background()
	c, id, saves, _ := newPlayable(t)
	_, err := c.StartSession(ctx, id, "", &recordUI{})
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(saves, "b.sav"), []byte("unsent"), 0o644))
	g := mustFind(t, c, id)
	_, err = c.Library.UpdateDevice(id, c.DeviceID(), func(d *library.DeviceConfig) { d.Paths = nil })
	require.NoError(t, err)
	done, notice, err := c.EndSession(ctx, id)
	require.NoError(t, err)
	require.False(t, done)
	require.NotNil(t, notice)
	require.Equal(t, NoticeFailed, notice.Kind)
	other := secondEngine(t, c)
	require.ErrorIs(t, other.CheckPending(ctx, id), syncer.ErrPending)
	requireMarker(t, c, id, true)
	_, err = c.Library.UpdateDevice(id, c.DeviceID(), func(d *library.DeviceConfig) { d.Paths = g.Devices[c.DeviceID()].Paths })
	require.NoError(t, err)
	done, notice, err = c.EndPending(ctx, id)
	require.NoError(t, err)
	require.True(t, done)
	require.NotNil(t, notice)
	require.Equal(t, NoticeUploaded, notice.Kind)
	require.NoError(t, other.CheckPending(ctx, id))
}
