package syncer

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestPendingSurvivesSleepAndManualSync(t *testing.T) {
	ctx := context.Background()
	dir := setupCloud(t)
	pc, j := newDevice(t, dir, "Glass")
	deck, k := newDevice(t, dir, "Deck")
	write(t, j.Slots[0].LocalPath, "one.sav", "old")
	mustSync(t, pc, j, ResolveAuto, ActionPush)
	mustSync(t, deck, k, ResolveAuto, ActionPull)
	l := deck.NewSession(k, nil)
	l.Since = l.Since.Add(-72 * time.Hour)
	require.NoError(t, deck.PublishSession(ctx, k.GameID, l))
	require.NoError(t, deck.ReleaseLock(ctx, k.GameID)) // even losing the legacy lock is harmless
	locks, err := pc.PendingSessions(ctx, j.GameID)
	require.NoError(t, err)
	require.Equal(t, []Lock{l}, locks)
	write(t, j.Slots[0].LocalPath, "one.sav", "different")
	for _, resolution := range []Resolution{ResolveAuto, ResolveLocal, ResolveCloud} {
		_, _, err := pc.Sync(ctx, j, resolution)
		require.ErrorIs(t, err, ErrPending)
	}
	require.Equal(t, "different", read(t, j.Slots[0].LocalPath, "one.sav"))
	require.Equal(t, "old", read(t, filepath.Join(dir, currentDir(j.GameID), "saves"), "one.sav"))
	mustSync(t, deck, k, ResolveAuto, ActionNone)
	require.NoError(t, pc.CheckPending(ctx, j.GameID))
}

func TestDeferredDevicesCannotConsumeOriginalOrEachOthersSessions(t *testing.T) {
	ctx := context.Background()
	dir := setupCloud(t)
	deck, j := newDevice(t, dir, "Deck")
	pc, k := newDevice(t, dir, "Glass")
	laptop, m := newDevice(t, dir, "Laptop")
	write(t, j.Slots[0].LocalPath, "a.sav", "start")
	mustSync(t, deck, j, ResolveAuto, ActionPush)
	mustSync(t, pc, k, ResolveAuto, ActionPull)
	mustSync(t, laptop, m, ResolveAuto, ActionPull)
	for _, d := range []*Engine{deck, pc, laptop} {
		others, err := d.PendingSessions(ctx, j.GameID)
		require.NoError(t, err)
		require.NoError(t, d.PublishSession(ctx, j.GameID, d.NewSession(j, others)))
	}
	require.ErrorIs(t, pc.CheckPending(ctx, k.GameID), ErrPending)
	require.ErrorIs(t, laptop.CheckPending(ctx, m.GameID), ErrPending)
	require.NoError(t, deck.CheckPending(ctx, j.GameID))
	write(t, j.Slots[0].LocalPath, "a.sav", "new deck")
	write(t, k.Slots[0].LocalPath, "a.sav", "new glass")
	mustSync(t, deck, j, ResolveAuto, ActionPush)
	remaining, err := deck.PendingSessions(ctx, j.GameID)
	require.NoError(t, err)
	require.Len(t, remaining, 2)
	require.ErrorIs(t, laptop.CheckPending(ctx, m.GameID), ErrPending)
	mustSync(t, pc, k, ResolveAuto, ActionConflict)
	require.ErrorIs(t, laptop.CheckPending(ctx, m.GameID), ErrPending)
	mustSync(t, pc, k, ResolveCloud, ActionPull)
	require.NoError(t, laptop.CheckPending(ctx, m.GameID))
	mustSync(t, laptop, m, ResolveAuto, ActionPull)
	require.NoError(t, deck.CheckPending(ctx, j.GameID))
}

func TestPendingRequiresActualContentAndEligibility(t *testing.T) {
	ctx := context.Background()
	dir := setupCloud(t)
	pc, j := newDevice(t, dir, "Glass")
	deck, k := newDevice(t, dir, "Deck")
	write(t, j.Slots[0].LocalPath, "a.sav", "AAA")
	mustSync(t, pc, j, ResolveAuto, ActionPush)
	require.NoError(t, pc.PublishSession(ctx, j.GameID, pc.NewSession(j, nil)))
	name := filepath.Join(j.Slots[0].LocalPath, "a.sav")
	stat, err := os.Stat(name)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(name, []byte("BBB"), 0o644))
	require.NoError(t, os.Chtimes(name, stat.ModTime(), stat.ModTime()))
	p, err := pc.Plan(ctx, j)
	require.NoError(t, err)
	require.Equal(t, ActionPush, p.Action)
	refused := errors.New("eligibility changed")
	pc.BeforeApply = func(context.Context, Job) error { return refused }
	_, err = pc.Apply(ctx, p, ResolveLocal)
	require.ErrorIs(t, err, ErrIneligible)
	require.ErrorIs(t, err, refused)
	require.ErrorIs(t, deck.CheckPending(ctx, k.GameID), ErrPending)
	require.Equal(t, "AAA", read(t, filepath.Join(dir, currentDir(j.GameID), "saves"), "a.sav"))
	pc.BeforeApply = nil
	mustSync(t, pc, j, ResolveAuto, ActionPush)
	mustSync(t, deck, k, ResolveAuto, ActionPull)
	require.Equal(t, "BBB", read(t, k.Slots[0].LocalPath, "a.sav"))
}

func TestPendingReadFailureNeverMeansClear(t *testing.T) {
	dir := setupCloud(t)
	pc, j := newDevice(t, dir, "Glass")
	ctx := context.Background()
	record := pc.NewSession(j, nil)
	write(t, filepath.Join(dir, pendingDir(j.GameID)), record.SessionID+".json", "{")
	require.Error(t, pc.CheckPending(ctx, j.GameID))
	write(t, j.Slots[0].LocalPath, "a.sav", "local")
	_, _, err := pc.Sync(ctx, j, ResolveLocal)
	require.Error(t, err)
	require.NoFileExists(t, filepath.Join(dir, manifestPath(j.GameID)))
}

func TestRetireOnlyExactForeignSession(t *testing.T) {
	ctx := context.Background()
	dir := setupCloud(t)
	pc, j := newDevice(t, dir, "Glass")
	deck, k := newDevice(t, dir, "Deck")
	first, second := deck.NewSession(k, nil), deck.NewSession(k, nil)
	require.NoError(t, deck.PublishSession(ctx, k.GameID, first))
	require.NoError(t, deck.PublishSession(ctx, k.GameID, second))
	require.Error(t, pc.RetireSession(ctx, j, "wrong", first.SessionID))
	require.Error(t, pc.RetireSession(ctx, j, first.Device, "../lock"))
	require.Error(t, deck.RetireSession(ctx, k, first.Device, first.SessionID))
	pc.BeforeApply = func(context.Context, Job) error { return errors.New("not eligible") }
	require.ErrorIs(t, pc.RetireSession(ctx, j, first.Device, first.SessionID), ErrIneligible)
	pc.BeforeApply = nil
	require.NoError(t, pc.RetireSession(ctx, j, first.Device, first.SessionID))
	require.Error(t, pc.RetireSession(ctx, j, first.Device, first.SessionID))
	remaining, err := pc.PendingSessions(ctx, j.GameID)
	require.NoError(t, err)
	require.Equal(t, []Lock{second}, remaining)
	mirror, err := pc.CheckLock(ctx, j.GameID)
	require.NoError(t, err)
	require.Equal(t, &second, mirror)
	require.NoError(t, pc.RetireSession(ctx, j, second.Device, second.SessionID))
	require.NoError(t, pc.CheckPending(ctx, j.GameID))
}

func TestSessionAppearingBetweenCheckAndPublication(t *testing.T) {
	ctx := context.Background()
	dir := setupCloud(t)
	pc, j := newDevice(t, dir, "Glass")
	deck, k := newDevice(t, dir, "Deck")
	first, second := deck.NewSession(k, nil), pc.NewSession(j, nil)
	require.NoError(t, deck.PublishSession(ctx, k.GameID, first))
	require.ErrorIs(t, pc.PublishSession(ctx, j.GameID, second), ErrPending)
	require.NoError(t, pc.WithdrawLaunch(ctx, j.GameID, second))
	require.NoError(t, deck.CheckPending(ctx, k.GameID))
	require.ErrorIs(t, pc.CheckPending(ctx, j.GameID), ErrPending)
}
