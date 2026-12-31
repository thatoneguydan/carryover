package core

import (
	"context"
	"errors"
	"fmt"
	"log"

	"github.com/akfaiz/carryover/internal/app/appdir"
	"github.com/akfaiz/carryover/internal/app/msg"
	"github.com/akfaiz/carryover/internal/cloudsync/syncer"
)

// prepare is the launch gate shared by Steam shortcuts, the desktop launcher
// and detached sessions. A player can elect to continue from local saves,
// but that decision never grants permission to replace another device's saves.
func (s *playSession) prepare(ctx context.Context, detached bool, ui SessionUI) error {
	pre, done := cancelablePhase(ctx, ui)
	ui.Status("sync", msg.SessionChecking.Msg())
	others, err := s.checkBeforePlay(pre, ui)
	if done() || ctx.Err() != nil {
		return ErrCancelled
	}
	if errors.Is(err, ErrCancelled) || errors.Is(err, syncer.ErrIneligible) || errors.Is(err, syncer.ErrPending) {
		return err
	}

	if err != nil {
		if IsOffline(err) {
			s.res.PreOffline = true
			ui.Status("offline", msg.SessionOfflineNoSync.Msg())
			err = fmt.Errorf("unable to verify saves on other devices while offline: %w", err)
		} else {
			s.c.States.SetError(s.key, err)
		}
		if !ui.ConfirmSyncFailure(ctx, s.game, err, true) || ctx.Err() != nil {
			return ErrCancelled
		}
	}
	if s.res.PreAction == syncer.ActionConflict {
		// A headless invocation cannot consent to playing a divergent save.
		switch ui.(type) {
		case HeadlessUI, *HeadlessUI:
			return ErrCancelled
		}
	}

	if !s.res.PreOffline {
		if err := s.eng.ValidateApply(ctx, s.job); err != nil {
			return err
		}
	}
	record := s.eng.NewSession(s.job, others)
	s.info = sessionInfo{Game: s.game.ID, Emulator: s.emuID, Detached: detached, Pending: &record}
	if err := appdir.WriteJSONAtomic(s.c.sessionMarkerPath(s.ckey), s.info); err != nil {
		return fmt.Errorf("could not record this save session: %w", err)
	}
	if !s.res.PreOffline {
		// Publish synchronously. No cloud marker is possible for a fully
		// offline start; the local record is published on reconnection.
		if publishErr := s.eng.PublishSession(ctx, s.ckey, record); publishErr != nil {
			if errors.Is(publishErr, syncer.ErrPending) || ctx.Err() != nil || !ui.ConfirmSyncFailure(ctx, s.game, publishErr, true) {
				// Do not create a circular dependency between two devices
				// that both started after seeing an empty session list.
				if err := s.eng.WithdrawLaunch(ctx, s.ckey, record); err == nil {
					s.c.clearSession(s.ckey)
				} else {
					s.info.Ended = true
					s.c.writeSession(s.ckey, s.info)
				}
				if errors.Is(publishErr, syncer.ErrPending) {
					return publishErr
				}
				return ErrCancelled
			}
		} else {
			s.info.Published = true
			s.c.writeSession(s.ckey, s.info)
		}
	}
	if s.c.WatchSession != nil && !detached {
		go s.c.WatchSession(s.ckey)
	}
	return nil
}

func (s *playSession) checkBeforePlay(ctx context.Context, ui SessionUI) ([]syncer.Lock, error) {
	s.res.PreAction = syncer.ActionNone
	if err := s.c.Online(ctx); err != nil {
		return nil, err
	}
	others, err := s.eng.PendingSessions(ctx, s.ckey)
	if err != nil {
		return nil, err
	}
	for i := range others {
		if !ui.ConfirmLock(ctx, s.game, &others[i]) {
			return nil, ErrCancelled
		}
	}
	if len(others) != 0 {
		log.Printf("play %s: using local saves while another device has an unresolved session", s.key)
		return others, nil
	}
	s.res.PreAction, err = s.syncBeforePlay(ctx, ui)
	return nil, err
}

// Reconnecting after starting offline is like taking the second turn. Give
// priority to any earlier session but make our own unsent progress visible.
func (c *Core) publishIfNeeded(ctx context.Context, eng *syncer.Engine, job syncer.Job, info *sessionInfo) error {
	if info.Pending == nil || info.Published {
		return nil
	}
	if err := eng.ValidateApply(ctx, job); err != nil {
		return err
	}
	others, err := eng.PendingSessions(ctx, job.GameID)
	if err != nil {
		return err
	}
	if len(others) > 0 && len(info.Pending.WaitFor) == 0 {
		info.Pending.WaitFor = eng.NewSession(job, others).WaitFor
		c.writeSession(job.GameID, *info)
	}
	if err := eng.PublishSession(ctx, job.GameID, *info.Pending); err != nil {
		return err
	}
	info.Published = true
	c.writeSession(job.GameID, *info)
	return nil
}

// finishManualSession retires a postponed local marker only after a
// successful sync of the exact profile. A running game still owns its marker.
func (c *Core) finishManualSession(job syncer.Job) {
	if _, playing := c.playing.Load(job.GameID); playing {
		return
	}
	info, ok := c.readSession(job.GameID)
	if ok && info.Ended && SyncKey(info.Game, info.Emulator) == job.StateID() {
		c.clearSession(job.GameID)
	}
}
