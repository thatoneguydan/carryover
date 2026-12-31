package main

import (
	"context"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/akfaiz/carryover/internal/app/appdir"
	"github.com/akfaiz/carryover/internal/app/msg"
	"github.com/akfaiz/carryover/internal/cloudsync/syncer"
	"github.com/akfaiz/carryover/internal/core"
	"github.com/akfaiz/carryover/services"
)

// One short-lived overlay on the normal background report. Never copy raw
// service messages, file paths, error strings or credentials into Steam.
type steamProgress struct {
	AppID     string       `json:"appId"`
	State     string       `json:"state"`
	Detail    string       `json:"detail"`
	UpdatedAt time.Time    `json:"updatedAt"`
	Prompt    *steamPrompt `json:"prompt,omitempty"`
}

type steamSession struct {
	path, gameID string
	mu           sync.Mutex
	progress     steamProgress
	postPlay     bool
	stopped      bool
}

const steamAppEnv = "CARRYOVER_STEAM_APPID"

func steamWrapperRequested(args []string) bool {
	_, opted := os.LookupEnv(steamAppEnv)
	return opted && len(args) > 0 && args[0] == "run"
}

func steamSessionFile(c *core.Core) string {
	app := os.Getenv(steamAppEnv)
	n, err := strconv.ParseUint(app, 10, 32)
	if err != nil || n == 0 || strconv.FormatUint(n, 10) != app ||
		(runtime.GOOS != "windows" && runtime.GOOS != "linux") ||
		(runtime.GOOS == "windows" && !filepath.IsAbs(os.Getenv("LOCALAPPDATA"))) ||
		!filepath.IsAbs(c.Dirs.Root) || c.Dirs.Root != defaultPairedHome() {
		return ""
	}
	return filepath.Join(filepath.Dir(steamStatusPath(c)), "steam-session.json")
}

func newSteamSession(c *core.Core, id string, opts core.RunOptions) *steamSession {
	app, path := os.Getenv(steamAppEnv), steamSessionFile(c)
	if path == "" || opts.NoSync || opts.Emulator != "" || len(opts.Command) != 0 ||
		!c.PairedSteam || !c.CloudConfigured() || !c.Settings.Get().SyncLibrary {
		return nil
	}
	g, err := c.Library.Get(id)
	if err != nil || g.Devices[c.DeviceID()].PairAppID != app || len(g.Emulators) != 0 {
		return nil
	}
	// Reuse the launcher's actual checks for reciprocal approval, selected
	// saves and the installed Steam entry. The app ID alone grants nothing.
	if _, err := c.Job(g); err != nil {
		return nil
	}
	return &steamSession{
		path: path, gameID: g.ID,
		progress: steamProgress{AppID: app, State: "syncing", Detail: "Checking cloud saves…"},
	}
}

// The paired Steam shortcut uses the interactive session service directly.
// No desktop GUI is created, including for failures, conflicts or lock warnings.
func runSteamSession(c *core.Core, id string, opts core.RunOptions) int {
	// One Steam client consumes one report. A second wrapper must not
	// overwrite an active session's question or answer.
	lock, err := syncer.AcquireLocalLock(c.Dirs.StateDir(), "steam-display")
	if err != nil {
		log.Printf("Steam session unavailable: %v", err)
		return 1
	}
	defer lock.Release()
	s := newSteamSession(c, id, opts)
	if s == nil {
		if path := steamSessionFile(c); path != "" {
			report := steamSession{path: path, progress: steamProgress{AppID: os.Getenv(steamAppEnv)}}
			report.publish("error", "Launch stopped. Check this game's save pairing.")
		}
		log.Print("Steam session requires a matching approved game and paired profile")
		return 1
	}
	// Neither the game nor a nested launcher should inherit this instruction.
	if err := os.Unsetenv(steamAppEnv); err != nil {
		return 1
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	signals := make(chan os.Signal, 4)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	defer signal.Stop(signals)

	bus := services.NewBus()
	svc := services.NewSessionService(c, bus)
	opts.Emulator = core.NativeProfile
	done := services.ConfigureWrapper(svc, s.gameID, opts)
	var started atomic.Bool
	svc.OnGameRunning = func(running bool) {
		if running {
			started.Store(true)
		}
	}
	go func() {
		for {
			select {
			case <-signals:
				// Steam Stop signals the game too. Outlive it to upload its
				// saves, with the detached watcher in case of SIGKILL.
				if !started.Load() {
					cancel()
				}
			case <-ctx.Done():
				return
			}
		}
	}()
	bus.OnPrompt(func(p services.Prompt) {
		answer := s.ask(ctx, p, 2*time.Minute)
		// The desktop UI lets a skipped conflict proceed to local play.
		// Steam's Cancel must instead end the launch before any game starts.
		if p.BeforePlay && answer == "skip" {
			cancel()
		}
		svc.Respond(p.ID, answer)
	})
	stop := s.watch(bus, 30*time.Second)
	defer stop()
	watchSessions(c)
	if _, err := c.RecoverSessions(ctx); err != nil {
		log.Printf("recover sessions: %v", err)
	}
	if ctx.Err() != nil {
		s.onStatus(services.Status{GameID: s.gameID, Phase: "done"})
		return 1
	}
	svc.StartContext(ctx)
	out := <-done
	if out.Err != nil {
		log.Printf("Steam launch: %v", out.Err)
		if out.ExitCode == 0 {
			return 1
		}
	}
	return out.ExitCode
}

// Keep a long game or unanswered decision fresh, then let the report expire.
func (s *steamSession) watch(bus *services.Bus, interval time.Duration) func() {
	bus.OnStatus(s.onStatus)
	bus.OnSync(s.onTransfer)
	s.refresh()
	tick := time.NewTicker(interval)
	stop := make(chan struct{})
	go func() {
		defer tick.Stop()
		for {
			select {
			case <-tick.C:
				s.refresh()
			case <-stop:
				return
			}
		}
	}()
	return func() {
		s.mu.Lock()
		s.stopped = true
		s.mu.Unlock()
		close(stop)
	}
}

func (s *steamSession) refresh() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.publish(s.progress.State, s.progress.Detail)
}

// Call only while holding mu. This small file is independent from the
// transfer engine. A failed display update must never cancel a save.
func (s *steamSession) publish(state, detail string) bool {
	if s.stopped {
		return false
	}
	s.progress.State, s.progress.Detail, s.progress.UpdatedAt = state, detail, time.Now().UTC()
	if err := appdir.WriteJSONAtomic(s.path, s.progress); err != nil {
		log.Printf("Steam session display: %v", err)
		return false
	}
	return true
}

// Transfers can run on either side of play. They supply presentation only,
// never evidence that a session finished or its upload was successful.
func (s *steamSession) onTransfer(ev syncer.Event) {
	if ev.GameID != s.gameID || (ev.Phase != "download" && ev.Phase != "upload") {
		return
	}
	detail := "Downloading saves…"
	if ev.Phase == "upload" {
		detail = "Uploading saves…"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.progress.State == "syncing" && s.progress.Prompt == nil && s.progress.Detail != detail {
		s.publish("syncing", detail)
	}
}

func (s *steamSession) onStatus(st services.Status) {
	if st.GameID != s.gameID {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	switch st.Phase {
	case "sync":
		if st.BeforePlay {
			s.publish("syncing", "Checking cloud saves…")
		} else {
			s.postPlay = true
			s.publish("syncing", "Uploading saves…")
		}
	case "playing":
		s.publish("playing", "Save sync will run when the game closes.")
	case "offline":
		s.publish("offline", "Could not reach the save service.")
	case "nosync", "error":
		if s.postPlay {
			s.publish("error", "Could not finish syncing. Saves are still on this device.")
		} else {
			s.publish("error", "Launch stopped. Check your save setup.")
		}
	case "done":
		var code msg.Code
		if st.Msg != nil {
			code = st.Msg.Code
		}
		switch {
		case code == msg.SessionClosedOffline.Code:
			s.publish("offline", "Saves are on this device until sync resumes.")
		case code == msg.SessionClosedConflict.Code:
			s.publish("conflict", "Save conflict unresolved. Choose which save to keep on your next launch.")
		case st.NotUploaded:
			s.publish("pending", "Saves have not finished uploading.")
		case code == msg.SessionClosedSynced.Code && s.postPlay:
			s.publish("synced", "Save sync completed.")
		case s.progress.State == "syncing" || s.progress.State == "playing":
			s.publish("pending", "Launch stopped. Check save status before playing.")
		}
	}
}
