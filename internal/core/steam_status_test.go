package core

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/akfaiz/carryover/internal/cloudsync/syncer"
)

func TestSteamReportChecksBothDevicesWithoutSyncing(t *testing.T) {
	c, job, remote := approveSteamPair(t)
	ctx := context.Background()
	check := func(state string) SteamGameStatus {
		t.Helper()
		report := c.SteamStatus(ctx)
		require.Equal(t, 1, report.Version)
		require.Len(t, report.Games, 1)
		status := report.Games[0]
		require.Equal(t, job.GameID, status.GameID)
		require.Equal(t, state, status.State)
		require.False(t, status.CheckedAt.IsZero())
		b, err := json.Marshal(report)
		require.NoError(t, err)
		require.NotContains(t, string(b), "LocalPath")
		require.NotContains(t, string(b), "Native Port.exe")
		require.NotContains(t, string(b), pairPeer)
		return status
	}
	require.Equal(t, c.Settings.Get().DeviceName, check("pending").Device)
	require.NoFileExists(t, filepath.Join(remote, "games", job.GameID, "manifest.json"))
	eng, err := c.Engine()
	require.NoError(t, err)
	_, _, err = eng.Sync(ctx, job, syncer.ResolveAuto)
	require.NoError(t, err)
	check("synced")

	other := secondEngine(t, c)
	marker := other.NewSession(job, nil)
	marker.Since = marker.Since.Add(-60 * 24 * time.Hour)
	require.NoError(t, other.PublishSession(ctx, job.GameID, marker))
	require.Equal(t, "Deck", check("pending").Device)
	require.NoError(t, eng.RetireSession(ctx, job, marker.Device, marker.SessionID))
	check("synced")
	c.writeSession(job.GameID, sessionInfo{Game: job.GameID, Ended: true, Paused: true})
	check("conflict")
	c.clearSession(job.GameID)
	require.NoError(t, c.UnpairGame(ctx, job.GameID))
	require.Empty(t, c.SteamStatus(ctx).Games)
}

func TestPairedDriveUnavailableAfterPlanning(t *testing.T) {
	c, job, remote := approveSteamPair(t)
	ctx := context.Background()
	eng, err := c.Engine()
	require.NoError(t, err)
	plan, err := eng.Plan(ctx, job)
	require.NoError(t, err)
	local := job.Slots[0].LocalPath
	require.NoError(t, os.Rename(local, filepath.Join(t.TempDir(), "absent")))
	_, err = eng.Apply(ctx, plan, syncer.ResolveAuto)
	require.ErrorIs(t, err, syncer.ErrIneligible)
	require.NoFileExists(t, filepath.Join(remote, "games", job.GameID, "manifest.json"))
}
