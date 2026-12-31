package main

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"

	"github.com/akfaiz/carryover/internal/cloudsync/syncer"
	"github.com/akfaiz/carryover/services"
)

// Explicitly export only the data Steam needs to present the choice. In
// particular, a sync error can contain paths, account details and remote IDs.
type steamPrompt struct {
	ID         string     `json:"id"`
	Kind       string     `json:"kind"`
	BeforePlay bool       `json:"beforePlay"`
	Device     string     `json:"device,omitempty"`
	Since      *time.Time `json:"since,omitempty"`
	Local      *steamSave `json:"local,omitempty"`
	Cloud      *steamSave `json:"cloud,omitempty"`
	ExpiresAt  time.Time  `json:"expiresAt"`
}

type steamSave struct {
	Files  int       `json:"files"`
	Bytes  int64     `json:"bytes"`
	Newest time.Time `json:"newest"`
	Device string    `json:"device,omitempty"`
}

func steamDevice(name string) string {
	var clean []rune
	for _, r := range name {
		if unicode.IsLetter(r) || unicode.IsDigit(r) || strings.ContainsRune(" ._()-", r) {
			clean = append(clean, r)
			if len(clean) == 80 {
				break
			}
		}
	}
	return strings.TrimSpace(string(clean))
}

func steamSummary(s syncer.Summary) *steamSave {
	return &steamSave{Files: s.Files, Bytes: s.Bytes, Newest: s.Newest.UTC(), Device: steamDevice(s.DeviceName)}
}

func (s *steamSession) ask(ctx context.Context, p services.Prompt, ttl time.Duration) string {
	deny := "no"
	if p.Kind == "conflict" {
		deny = "skip"
	}
	id, err := uuid.Parse(p.ID)
	if err != nil || id == uuid.Nil || id.String() != p.ID || p.GameID != s.gameID || ctx.Err() != nil {
		return deny
	}
	q := &steamPrompt{ID: p.ID, Kind: p.Kind, BeforePlay: p.BeforePlay, ExpiresAt: time.Now().UTC().Add(ttl)}
	var state, detail string
	switch p.Kind {
	case "lock":
		if p.Lock == nil || !p.BeforePlay {
			return deny
		}
		q.Device = steamDevice(p.Lock.DeviceName)
		if !p.Lock.Since.IsZero() {
			since := p.Lock.Since.UTC()
			q.Since = &since
		}
		state, detail = "pending", "Another device has an unfinished save session."
	case "conflict":
		if p.Conflict == nil {
			return deny
		}
		q.Local, q.Cloud = steamSummary(p.Conflict.Local), steamSummary(p.Conflict.Remote)
		state, detail = "conflict", "Choose which save to keep."
	case "syncError":
		if !p.BeforePlay {
			// After play the service only reports the failed upload. Its
			// final status follows immediately, with no decision to make.
			return deny
		}
		state, detail = "error", "Could not verify cloud saves before launch."
	default:
		return deny
	}

	path := filepath.Join(filepath.Dir(s.path), "steam-answer-"+id.String()+".txt")
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		return deny // never accept a reply predating this question
	}
	s.mu.Lock()
	s.progress.Prompt = q
	shown := s.publish(state, detail)
	s.mu.Unlock()

	var answer string
	if shown {
		answer = q.wait(ctx, path)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.progress.Prompt = nil
	if answer == "" || answer == deny || ctx.Err() != nil {
		switch {
		case !p.BeforePlay:
			detail = "Conflict unresolved. Both saves have been kept."
		case !shown:
			detail = "Could not display the save prompt. Launch cancelled."
		case answer == "" && ctx.Err() == nil:
			detail = "No valid choice received in Steam. Launch cancelled."
		default:
			detail = "Launch cancelled."
		}
		s.publish(state, detail)
		return deny
	}
	if !s.publish("syncing", "Continuing save checks…") {
		return deny
	}
	return answer
}

func (q *steamPrompt) wait(ctx context.Context, path string) string {
	timeout := time.NewTimer(time.Until(q.ExpiresAt))
	defer timeout.Stop()
	poll := time.NewTicker(150 * time.Millisecond)
	defer poll.Stop()
	for {
		select {
		case <-ctx.Done():
			return ""
		case <-timeout.C:
			return ""
		case <-poll.C:
			if !time.Now().Before(q.ExpiresAt) {
				return ""
			}
			answer, ready := readSteamAnswer(path)
			if !ready {
				continue
			}
			if !time.Now().Before(q.ExpiresAt) || ctx.Err() != nil {
				return ""
			}
			if q.Kind == "conflict" {
				if answer == "local" || answer == "cloud" || answer == "skip" {
					return answer
				}
			} else if answer == "yes" || answer == "no" {
				return answer
			}
			return ""
		}
	}
}

// Only a single-use private regular file can carry an affirmative choice.
// A plugin may still be between exclusive creation and its single short write.
func readSteamAnswer(path string) (answer string, ready bool) {
	before, err := os.Lstat(path)
	if err != nil {
		return "", !os.IsNotExist(err)
	}
	if !before.Mode().IsRegular() || before.Size() > 5 {
		return "", true
	}
	if before.Size() == 0 {
		return "", false
	}
	f, err := openSteamAnswer(path)
	if err != nil {
		return "", false
	}
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || !os.SameFile(before, info) || !privateSteamAnswer(f, info) {
		f.Close()
		return "", true
	}
	b, err := io.ReadAll(io.LimitReader(f, 6))
	f.Close()
	after, statErr := os.Lstat(path)
	if err != nil || statErr != nil || !os.SameFile(info, after) || !after.Mode().IsRegular() ||
		len(b) > 5 || int64(len(b)) != info.Size() || info.Size() != after.Size() || os.Remove(path) != nil {
		return "", true
	}
	return string(b), true
}
