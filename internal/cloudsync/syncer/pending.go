package syncer

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
)

// Each play session owns its own file. Unlike lock.json, it survives a long
// suspend and cannot be overwritten by someone choosing "play anyway".
var ErrPending = errors.New("save sync is still pending")

// ErrIneligible cannot be overridden from the sync failure dialog.
var ErrIneligible = errors.New("save sync is not permitted")

// ValidateApply checks game eligibility on the same job a write will affect.
func (e *Engine) ValidateApply(ctx context.Context, job Job) error {
	if e.BeforeApply != nil {
		if err := e.BeforeApply(ctx, job); err != nil {
			return fmt.Errorf("%w: %w", ErrIneligible, err)
		}
	}
	return nil
}

// Re-resolving catches a junction or link being redirected while the
// player answered a prompt. The catalog still names the configured path.
func (e *Engine) validatePlan(ctx context.Context, p *Plan) error {
	if p.configured.GameID == "" {
		return e.ValidateApply(ctx, p.Job)
	}
	if !reflect.DeepEqual(withResolvedSlots(p.configured), p.Job) {
		return fmt.Errorf("%w: the save folder changed during sync", ErrIneligible)
	}
	return e.ValidateApply(ctx, p.configured)
}

func pendingDir(game string) string { return gameDir(game) + "/pending" }

type pendingSet struct {
	own, foreign []Lock
}

func (e *Engine) pending(ctx context.Context, game string) (pendingSet, error) {
	var set pendingSet
	_, files, err := e.Client.List(ctx, pendingDir(game))
	if err != nil {
		return set, err
	}
	for _, file := range files {
		id, ok := strings.CutSuffix(file, ".json")
		if !ok {
			continue
		}
		if uuid.Validate(id) != nil {
			return set, errors.New("invalid pending session filename")
		}
		var l Lock
		found, err := e.Client.ReadJSON(ctx, pendingDir(game)+"/"+file, &l)
		if err != nil {
			return set, err
		}
		if !found { // completed since listing
			continue
		}
		if l.SessionID != id || l.Device == "" || l.Since.IsZero() || l.StateKey == "" {
			return set, errors.New("invalid pending session record")
		}
		if l.Device == e.Device.ID {
			set.own = append(set.own, l)
		} else {
			set.foreign = append(set.foreign, l)
		}
	}
	// Stock installations publish only lock.json. Do not duplicate the
	// compatibility lock alongside this device's durable session record.
	l, err := e.CheckLock(ctx, game)
	if err != nil {
		return set, err
	}
	if l != nil && !slices.ContainsFunc(set.foreign, func(p Lock) bool { return p.Device == l.Device }) {
		set.foreign = append(set.foreign, *l)
	}
	return set, nil
}

// PendingSessions returns other devices' unresolved sessions for display.
func (e *Engine) PendingSessions(ctx context.Context, game string) ([]Lock, error) {
	set, err := e.pending(ctx, game)
	return set.foreign, err
}

// UnfinishedSessions also includes uploads interrupted on this device,
// even if the local marker can no longer be read.
func (e *Engine) UnfinishedSessions(ctx context.Context, game string) ([]Lock, error) {
	set, err := e.pending(ctx, game)
	return append(set.foreign, set.own...), err
}

// A second device which explicitly continued from local saves must let
// the first device finish. Only that specific session gets priority. A
// later launch on either device checks all outstanding sessions again.
func (set pendingSet) check(state string) error {
	for _, l := range set.own {
		if state != "" && l.StateKey != state {
			return fmt.Errorf("%w for another profile on this device (%s)", ErrPending, l.StateKey)
		}
	}
	for _, l := range set.foreign {
		if !slices.ContainsFunc(set.own, func(m Lock) bool { return slices.Contains(l.WaitFor, m.SessionID) }) {
			return fmt.Errorf("%w on %s since %s", ErrPending, l.DeviceName, l.Since.Local().Format(time.RFC3339))
		}
	}
	return nil
}

// CheckPending checks whether this device may sync. It never consumes a marker.
func (e *Engine) CheckPending(ctx context.Context, game string) error {
	set, err := e.pending(ctx, game)
	if err != nil {
		return err
	}
	return set.check("")
}

// NewSession makes the record that will be saved locally before publication.
// The IDs in WaitFor are the precise sessions the player chose to play alongside.
func (e *Engine) NewSession(job Job, others []Lock) Lock {
	l := Lock{Device: e.Device.ID, DeviceName: e.Device.Name, Since: time.Now().UTC(),
		SessionID: uuid.NewString(), StateKey: job.StateID()}
	for _, other := range others {
		l.WaitFor = append(l.WaitFor, other.waitID())
	}
	return l
}

// Older clients do not provide a session ID. A different legacy session
// on the same device has a different start time.
func (l Lock) waitID() string {
	if l.SessionID != "" {
		return l.SessionID
	}
	return l.Device + "@" + l.Since.UTC().Format(time.RFC3339Nano)
}

// PublishSession runs synchronously before launch, or at reconnect for an
// offline session. A read-back catches failed or incomplete publication.
func (e *Engine) PublishSession(ctx context.Context, game string, l Lock) error {
	if l.Device != e.Device.ID || l.Device == "" || l.StateKey == "" || uuid.Validate(l.SessionID) != nil {
		return errors.New("invalid local save session")
	}
	name := pendingDir(game) + "/" + l.SessionID + ".json"
	if err := e.Client.WriteJSON(ctx, name, l); err != nil {
		return err
	}
	set, err := e.pending(ctx, game)
	if err != nil {
		return err
	}
	if !slices.ContainsFunc(set.own, func(m Lock) bool {
		return m.SessionID == l.SessionID && m.StateKey == l.StateKey && slices.Equal(m.WaitFor, l.WaitFor)
	}) {
		return errors.New("could not verify the pending save session")
	}
	if len(set.foreign) == 0 {
		// Only mirror the primary session for older clients. A deferred
		// session must never replace the first device's warning.
		return e.Client.WriteJSON(ctx, lockPath(game), l)
	}
	// Another device may have started between our pre-flight check
	// and publication. Only proceed for the sessions the player saw.
	for _, other := range set.foreign {
		if !slices.Contains(l.WaitFor, other.waitID()) && !slices.Contains(other.WaitFor, l.SessionID) {
			return fmt.Errorf("%w on %s, please check again", ErrPending, other.DeviceName)
		}
	}
	return nil
}

// WithdrawLaunch removes only a new marker for a game which never started.
// A watcher retry or successful launch must not use this path.
func (e *Engine) WithdrawLaunch(ctx context.Context, game string, l Lock) error {
	if l.Device != e.Device.ID || uuid.Validate(l.SessionID) != nil {
		return errors.New("invalid local save session")
	}
	return e.Client.Delete(ctx, pendingDir(game)+"/"+l.SessionID+".json")
}

// resolvePending re-checks both the uploaded manifest and current local bytes.
// Clear only records observed before this sync. The caller owns the local game
// lock, so an upload can never consume a subsequent session's warning.
func (e *Engine) resolvePending(ctx context.Context, job Job, own []Lock) error {
	if len(own) == 0 {
		return nil
	}
	var current Manifest
	found, err := e.Client.ReadJSON(ctx, manifestPath(job.GameID), &current)
	if err != nil {
		return err
	}
	local, err := ScanLocal(ctx, job.Slots, nil)
	if err != nil {
		return err
	}
	if (!found && len(local.Files) > 0) || !SameFiles(local, filterManifest(&current, job.Slots)) {
		return fmt.Errorf("%w: local and cloud saves have not converged", ErrPending)
	}
	return e.removeSessions(ctx, job, own)
}

func (e *Engine) removeSessions(ctx context.Context, job Job, own []Lock) error {
	for _, l := range own {
		if l.StateKey == job.StateID() && l.Device == e.Device.ID {
			if err := e.Client.Delete(ctx, pendingDir(job.GameID)+"/"+l.SessionID+".json"); err != nil {
				return err
			}
		}
	}
	return e.ReleaseLock(ctx, job.GameID)
}

// FinishUnchanged is for the detached watcher: a newer cloud save must
// never be downloaded into a game folder by an unattended recovery.
func (e *Engine) FinishUnchanged(ctx context.Context, p *Plan) error {
	if err := e.validatePlan(ctx, p); err != nil {
		return err
	}
	if p.Action != ActionPull && p.Action != ActionNone {
		return ErrPending
	}
	set, err := e.pending(ctx, p.Job.GameID)
	if err != nil {
		return err
	}
	local, err := ScanLocal(ctx, p.Job.Slots, nil)
	if err != nil {
		return err
	}
	if !SameFiles(local, p.Local) || (!SameFiles(local, p.Last) && !SameFiles(local, p.Remote)) {
		return ErrPending
	}
	return e.removeSessions(ctx, p.Job, set.own)
}

// RetireSession is the explicit escape hatch for a lost device. A caller
// must confirm the exact IDs from a previous status check. Never remove all
// warnings from a device: it may have begun another session meanwhile.
func (e *Engine) RetireSession(ctx context.Context, job Job, deviceID, sessionID string) error {
	if deviceID == "" || deviceID == e.Device.ID || uuid.Validate(sessionID) != nil {
		return errors.New("a foreign device ID and a pending session UUID are required")
	}
	if err := validateJob(job); err != nil {
		return err
	}
	if err := e.ValidateApply(ctx, job); err != nil {
		return err
	}
	name := pendingDir(job.GameID) + "/" + sessionID + ".json"
	var l Lock
	found, err := e.Client.ReadJSON(ctx, name, &l)
	if err != nil {
		return err
	}
	if !found || l.Device != deviceID || l.SessionID != sessionID {
		return errors.New("that device and pending session are no longer a match")
	}
	// Drop only this exact compatibility mirror, before removing the durable
	// record. Any error leaves the authoritative warning in place.
	var mirror Lock
	exists, err := e.Client.ReadJSON(ctx, lockPath(job.GameID), &mirror)
	if err != nil {
		return err
	}
	if exists && mirror.Device == deviceID && mirror.SessionID == sessionID {
		if err := e.Client.Delete(ctx, lockPath(job.GameID)); err != nil {
			return err
		}
	}
	return e.Client.Delete(ctx, name)
}
