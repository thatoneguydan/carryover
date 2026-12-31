package core

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/akfaiz/carryover/internal/app/appdir"
	"github.com/akfaiz/carryover/internal/app/msg"
	"github.com/akfaiz/carryover/internal/cloudsync/syncer"
)

// A session marker lets another process recover an interrupted upload.
// It is retained through failed attempts and explicit postponement. The
// separate per-session cloud record warns other devices even after sleep.

const sessionExt = ".session"

// sessionInfo is the content of a session marker: which profile is played, so
// a watcher can upload its saves. Markers written by older versions are empty.
type sessionInfo struct {
	Pending   *syncer.Lock `json:"pending,omitempty"`
	Published bool         `json:"published,omitempty"`
	Paused    bool         `json:"paused,omitempty"` // cancellation or unresolved conflict
	Game      string       `json:"game"`
	Emulator  string       `json:"emulator,omitempty"`
	// Ended indicates the game closed while its save session remains unresolved.
	Ended bool `json:"ended,omitempty"`
	// Detached: the session was started with StartSession, so no process
	// holds the game's local lock while it is played. Until it ends
	// (EndSession) it is open, not killed: RecoverSessions leaves it alone and
	// manual syncs are refused (ErrPlaying).
	Detached bool `json:"detached,omitempty"`
}

func (c *Core) sessionMarkerPath(cloudKey string) string {
	return filepath.Join(c.Dirs.StateDir(), cloudKey+sessionExt)
}

// markSession records that this device is about to hold cloudKey's cloud lock
// while gameID is played with emuID. Best-effort: without the marker a killed
// session just keeps its lock until it goes stale.
func (c *Core) markSession(cloudKey, gameID, emuID string) {
	c.writeSession(cloudKey, sessionInfo{Game: gameID, Emulator: emuID})
}

func (c *Core) writeSession(cloudKey string, info sessionInfo) {
	if err := appdir.WriteJSONAtomic(c.sessionMarkerPath(cloudKey), info); err != nil {
		log.Printf("session marker %s: %v", cloudKey, err)
	}
}

func (c *Core) clearSession(cloudKey string) {
	_ = os.Remove(c.sessionMarkerPath(cloudKey))
}

// readSession reads a session marker. ok is false when there is none; an old
// (empty) marker gives a zero sessionInfo. Never recover from partial JSON.
func (c *Core) readSession(cloudKey string) (info sessionInfo, ok bool) {
	b, err := os.ReadFile(c.sessionMarkerPath(cloudKey))
	if err != nil {
		return info, false
	}
	if len(b) != 0 && json.Unmarshal(b, &info) != nil {
		log.Printf("session marker %s could not be read; leaving it for recovery", cloudKey)
		return sessionInfo{}, false
	}
	return info, true
}

// OpenSession is a session started with StartSession and not ended yet.
type OpenSession struct {
	CloudKey string `json:"cloudKey"`
	Key      string `json:"key"` // the profile's sync key
	Game     string `json:"game"`
	Emulator string `json:"emulator,omitempty"`
}

// OpenSessions lists the sessions started with StartSession that EndSession
// hasn't finished, for an app whose process was killed while a game ran.
func (c *Core) OpenSessions() []OpenSession {
	entries, err := os.ReadDir(c.Dirs.StateDir())
	if err != nil {
		return nil
	}
	var out []OpenSession
	for _, e := range entries {
		id, ok := strings.CutSuffix(e.Name(), sessionExt)
		if !ok || e.IsDir() {
			continue
		}
		if info, ok := c.readSession(id); ok && info.Detached && !info.Ended {
			out = append(out, OpenSession{CloudKey: id, Key: SyncKey(info.Game, info.Emulator), Game: info.Game, Emulator: info.Emulator})
		}
	}
	return out
}

// RecoverSessions attempts the same upload-only recovery as the detached
// watcher. Releasing a lock by itself would claim unuploaded progress is safe.
func (c *Core) RecoverSessions(ctx context.Context) (int, error) {
	if !c.CloudConfigured() {
		return 0, nil
	}
	entries, err := os.ReadDir(c.Dirs.StateDir())
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	recovered := 0
	var failed error
	for _, entry := range entries {
		id, ok := strings.CutSuffix(entry.Name(), sessionExt)
		if !ok || entry.IsDir() || c.SessionOpen(id) {
			continue
		}
		done, notice, err := c.finishSession(ctx, id, 0, false, true)
		if errors.Is(err, syncer.ErrLocked) {
			continue
		}
		if offline(ctx, err) {
			break
		}
		if err != nil {
			failed = errors.Join(failed, err)
			if ctx.Err() != nil {
				break
			}
		}
		if notice != nil {
			_ = c.SaveNotice(*notice)
		}
		if done {
			recovered++
		}
	}
	return recovered, failed
}

// FinishSession completes the play session of cloudKey if its wrapper was
// killed (Steam's "Exit game"): it uploads the saves when only this device
// changed them, flags a conflict when both sides did, and releases the cloud
// lock, as Play would have after the game. It is run by the session watcher,
// a process started outside the game's process tree.
//
// It returns syncer.ErrLocked while the session is still running (its local
// lock is held), and finished=false with no error when there is nothing to do
// (the session ended normally and removed its marker). settle is waited after
// taking over the session, so a game that is still shutting down can finish
// writing its saves. notice, if not nil, is what the user should be told: an
// upload, a conflict or a failure (also when releasing the lock then fails).
// When the cloud can't be reached it returns at once with an error wrapping
// ErrOffline and keeps the marker for RecoverSessions or the next session.
func (c *Core) FinishSession(ctx context.Context, cloudKey string, settle time.Duration) (finished bool, notice *Notice, err error) {
	return c.finishSession(ctx, cloudKey, settle, false, false)
}

// finishSession is FinishSession; onlyEnded finishes only a session that has
// ended (its marker says Ended) and leaves one that started again alone: the
// marker is checked once the game's local lock is held, which a new session
// holds while it starts.
func (c *Core) finishSession(ctx context.Context, cloudKey string, settle time.Duration, onlyEnded, recovering bool) (finished bool, notice *Notice, err error) {
	if _, ok := c.readSession(cloudKey); !ok || !c.CloudConfigured() {
		return false, nil, nil
	}
	if _, ok := c.playing.Load(cloudKey); ok {
		return false, nil, syncer.ErrLocked
	}
	lock, err := syncer.AcquireLocalLock(c.Dirs.StateDir(), cloudKey)
	if err != nil {
		return false, nil, err
	}
	defer lock.Release()
	// The wrapper removes the marker before it releases the local lock: look
	// again now that the lock is ours.
	if _, ok := c.readSession(cloudKey); !ok {
		return false, nil, nil
	}
	if settle > 0 {
		select {
		case <-ctx.Done():
			return false, nil, ctx.Err()
		case <-time.After(settle):
		}
	}
	info, ok := c.readSession(cloudKey)
	if !ok || info.Paused || (onlyEnded && !info.Ended) || (recovering && info.Detached && !info.Ended) {
		return false, nil, nil // recovered by someone else meanwhile, or played again
	}
	// Offline, the upload and the release below would retry for minutes
	// while holding the game's local lock, and playing again would fail.
	if err := c.Online(ctx); err != nil {
		if !offline(ctx, err) {
			return false, nil, err
		}
		log.Printf("session %s: offline, left for the next start or sync: %v", cloudKey, err)
		if info.Ended || info.Game == "" {
			return false, nil, err // the session told the user itself
		}
		return false, c.offlineNotice(info), err
	}
	eng, err := c.Engine()
	if err != nil {
		return false, nil, err
	}
	switch {
	case info.Ended:
		log.Printf("session %s pending: finishing it", cloudKey)
	case info.Detached:
		log.Printf("session %s ended: finishing it", cloudKey)
	default:
		log.Printf("session %s ended without finishing (killed): finishing it", cloudKey)
	}
	if info.Game != "" {
		notice = c.uploadAfterKill(ctx, eng, cloudKey, &info)
		if notice != nil && (notice.Kind == NoticeConflict || notice.Kind == NoticeFailed) {
			info.Ended = true
			info.Paused = notice.Kind == NoticeConflict
			c.writeSession(cloudKey, info)
			return false, notice, nil
		}
	}
	if err := eng.ReleaseLock(ctx, cloudKey); err != nil {
		return false, notice, err
	}
	c.clearSession(cloudKey)
	return true, notice, nil
}

// offlineNotice tells the user that a killed session's saves weren't uploaded,
// as the cloud couldn't be reached (nil if the game no longer exists).
func (c *Core) offlineNotice(info sessionInfo) *Notice {
	g, err := c.Library.Get(info.Game)
	if err != nil {
		return nil
	}
	n := &Notice{Time: time.Now(), Key: SyncKey(info.Game, info.Emulator), Title: g.Name, Kind: NoticeOffline}
	if info.Emulator != "" {
		n.Title += " (" + c.ProfileName(info.Emulator) + ")"
	}
	return n
}

// uploadAfterKill does the upload a killed session missed, and returns what to
// tell the user (nil: nothing happened worth telling). Only an upload is done:
// if the cloud changed meanwhile, that is a conflict for the user to resolve
// (flagged as Play does without an answer), and never a download into a game
// folder nobody is looking at.
func (c *Core) uploadAfterKill(ctx context.Context, eng *syncer.Engine, cloudKey string, info *sessionInfo) *Notice {
	key := SyncKey(info.Game, info.Emulator)
	g, err := c.Library.Get(info.Game)
	if err != nil {
		log.Printf("finish session %s: %v", key, err)
		return &Notice{Time: time.Now(), Key: key, Title: info.Game, Kind: NoticeFailed, Err: err.Error()}
	}
	n := &Notice{Time: time.Now(), Key: key, Title: g.Name}
	if info.Emulator != "" {
		n.Title += " (" + c.ProfileName(info.Emulator) + ")"
	}
	job, err := c.JobFor(g, info.Emulator)
	if err == nil && job.GameID != cloudKey {
		err = errors.New("game profile changed since the interrupted session")
	}
	if err == nil {
		err = c.publishIfNeeded(ctx, eng, job, info)
	}
	if err == nil {
		var plan *syncer.Plan
		if plan, err = eng.Plan(ctx, job); err == nil {
			switch plan.Action {
			case syncer.ActionPush, syncer.ActionConflict:
				var action syncer.Action
				action, err = eng.Apply(ctx, plan, syncer.ResolveAuto)
				if errors.Is(err, syncer.ErrConflict) {
					// Flagged for the user (state.Conflict), not a sync error.
					log.Printf("finish session %s: conflict, both sides changed; left for the user", key)
					n.Kind = NoticeConflict
					return n
				}
				if err == nil {
					log.Printf("finish session %s: %s", key, action)
					n.Kind = NoticeUploaded
					return n
				}
			default:
				if err = eng.FinishUnchanged(ctx, plan); err != nil {
					break
				}
				log.Printf("finish session %s: nothing to upload (%s)", key, plan.Action)
				return nil
			}
		}
	}
	log.Printf("finish session %s: %v", key, err)
	c.States.SetError(key, err)
	failure := msg.Of(err)
	n.Kind, n.Err, n.ErrMsg = NoticeFailed, failure.Text, failure.Ptr()
	return n
}
