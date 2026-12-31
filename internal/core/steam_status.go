package core

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"time"

	"github.com/akfaiz/carryover/internal/cloudsync/syncer"
)

// Both Steam plugins use this report to identify eligible games. The launcher
// publishes time-limited decisions separately while a play session is active.
// Do not expose settings, remote paths, error strings or credentials here.
type SteamReport struct {
	Version   int               `json:"version"`
	UpdatedAt time.Time         `json:"updatedAt"`
	Games     []SteamGameStatus `json:"games"`
}
type SteamGameStatus struct {
	AppID     string    `json:"appId"`
	GameID    string    `json:"gameId"`
	Name      string    `json:"name"`
	State     string    `json:"state"`
	Device    string    `json:"device"`
	CheckedAt time.Time `json:"checkedAt"`
	Detail    string    `json:"detail,omitempty"`
}

func (c *Core) SteamStatus(ctx context.Context) SteamReport {
	report := SteamReport{Version: 1, Games: []SteamGameStatus{}}
	if c.PairedSteam {
		for _, g := range c.Library.List() {
			d := g.Devices[c.DeviceID()]
			if d.PairAppID == "" {
				continue
			}
			job, err := c.Job(g)
			if err != nil {
				continue
			}
			status := SteamGameStatus{AppID: d.PairAppID, GameID: g.ID, Name: g.Name, State: "unknown"}
			if err := c.checkSteamStatus(ctx, job, &status); err != nil {
				status.State, status.Detail = "error", "Could not verify the save. Open Carryover for details."
				if ctx.Err() != nil || IsOffline(err) || errors.Is(err, context.DeadlineExceeded) {
					status.State, status.Detail = "offline", "Could not reach the save service."
				}
			}
			status.CheckedAt = time.Now().UTC()
			report.Games = append(report.Games, status)
		}
	}
	report.UpdatedAt = time.Now().UTC()
	return report
}

func (c *Core) checkSteamStatus(ctx context.Context, job syncer.Job, s *SteamGameStatus) error {
	local := c.Settings.Get().DeviceName
	// Do not take a lock or delay a launch for a background status check.
	_, lockErr := os.Stat(filepath.Join(c.Dirs.StateDir(), job.GameID+".lock"))
	if info, ok := c.readSession(job.GameID); ok {
		s.Device = local
		switch {
		case info.Paused:
			s.State, s.Detail = "conflict", "Review the local and cloud saves before playing."
		case !info.Ended && (info.Detached || lockErr == nil):
			s.State, s.Detail = "playing", "This session has not finished syncing."
		default:
			s.State, s.Detail = "pending", "This device still has an unfinished save session."
		}
		return nil
	}
	if lockErr == nil {
		s.State, s.Device = "syncing", local
		return nil
	}
	if !errors.Is(lockErr, os.ErrNotExist) {
		return lockErr
	}
	if !c.CloudConfigured() {
		s.State, s.Detail = "offline", "No save service connected."
		return nil
	}
	e, err := c.Engine()
	if err != nil {
		return err
	}
	if err := e.ValidateApply(ctx, job); err != nil {
		return err
	}
	pending, err := e.UnfinishedSessions(ctx, job.GameID)
	if err != nil {
		return err
	}
	if len(pending) > 0 {
		s.State, s.Device = "pending", pending[0].DeviceName
		s.Detail = "A session started " + pending[0].Since.Local().Format(time.RFC1123) + " and has not finished syncing."
		return nil
	}
	plan, err := e.Plan(ctx, job)
	if err != nil {
		return err
	}
	s.Device = plan.RemoteSummary.DeviceName
	switch plan.Action {
	case syncer.ActionConflict:
		s.State, s.Detail = "conflict", "Both saves changed. Choose which to keep when you start the game."
	case syncer.ActionPush:
		s.State, s.Device, s.Detail = "pending", local, "This device has changes to upload."
	case syncer.ActionPull:
		s.State, s.Detail = "pending", "A save is ready to download."
	case syncer.ActionNone:
		if plan.HasRemote && syncer.SameFiles(plan.Local, plan.Remote) {
			s.State = "synced"
		} else {
			s.Detail = "No matching cloud save yet."
		}
	}
	return nil
}
