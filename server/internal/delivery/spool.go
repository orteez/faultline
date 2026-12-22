// Package delivery stores finished matches on disk and uploads them to the api
// until it confirms them (ADR-0030 §5). Uploads the api will never accept are
// moved to a dead-letter directory for an operator.
package delivery

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/orteez/faultline/server/internal/replay"
)

// deadDir holds, inside Config.Dir, entries the api permanently refused. They
// are not reloaded.
const deadDir = "dead"

type statusError int

func (e statusError) Error() string { return fmt.Sprintf("status %d", int(e)) }

// permanent reports whether sending the same bytes again cannot succeed.
func permanent(err error) bool {
	var code statusError
	return errors.As(err, &code) && (code == http.StatusBadRequest ||
		code == http.StatusNotFound || code == http.StatusRequestEntityTooLarge)
}

// Config tunes a Spool.
type Config struct {
	Dir          string // empty keeps entries in memory only
	APIURL       string // empty disables uploads; files then stay in Dir
	ServiceToken string
	Encoder      replay.Encoder // default replay.FLR2
	Client       *http.Client
	Logger       *slog.Logger
	MinBackoff   time.Duration // default 1 s
	MaxBackoff   time.Duration // default 60 s
}

// Result is the body of POST /v1/matches/{matchId}/result.
type Result struct {
	MatchID         string          `json:"matchId"`
	Reason          string          `json:"reason"`
	WinnerTeam      int8            `json:"winnerTeam"`
	WinReason       string          `json:"winReason"`
	Tick            uint32          `json:"tick"`
	Hash            uint32          `json:"hash"`
	Started         bool            `json:"started"`
	StartedAtUnixMs int64           `json:"startedAtUnixMs"`
	EndedAtUnixMs   int64           `json:"endedAtUnixMs"`
	DescriptorHash  uint32          `json:"descriptorHash"`
	Desyncs         []replay.Desync `json:"desyncs"`
	LockedSlots     []int           `json:"lockedSlots"`
}

type entry struct {
	MatchID     string `json:"matchId"`
	QueuedAt    int64  `json:"queuedAt"` // Unix ms
	Result      []byte `json:"result,omitempty"`
	Replay      []byte `json:"replay,omitempty"`
	ContentType string `json:"contentType,omitempty"`

	next    time.Time
	backoff time.Duration
}

// Spool is safe for concurrent use.
type Spool struct {
	cfg      Config
	log      *slog.Logger
	mu       sync.Mutex
	entries  map[string]*entry
	wake     chan struct{}
	failures atomic.Uint64
}

// New creates the directory and reloads entries left by an earlier process.
func New(cfg Config) (*Spool, error) {
	if cfg.Encoder == nil {
		cfg.Encoder = replay.FLR2{}
	}
	if cfg.Client == nil {
		cfg.Client = &http.Client{Timeout: 30 * time.Second}
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	if cfg.MinBackoff <= 0 {
		cfg.MinBackoff = time.Second
	}
	if cfg.MaxBackoff < cfg.MinBackoff {
		cfg.MaxBackoff = max(60*time.Second, cfg.MinBackoff)
	}
	cfg.APIURL = strings.TrimRight(cfg.APIURL, "/")
	s := &Spool{cfg: cfg, log: cfg.Logger, entries: map[string]*entry{}, wake: make(chan struct{}, 1)}
	if cfg.Dir == "" {
		return s, nil
	}
	if err := os.MkdirAll(cfg.Dir, 0o700); err != nil {
		return nil, fmt.Errorf("delivery: %w", err)
	}
	files, err := filepath.Glob(filepath.Join(cfg.Dir, "*.json"))
	if err != nil {
		return nil, fmt.Errorf("delivery: %w", err)
	}
	for _, f := range files {
		raw, err := os.ReadFile(f)
		var e entry
		if err == nil {
			err = json.Unmarshal(raw, &e)
		}
		if err != nil || e.MatchID == "" {
			s.log.Error("unreadable spool file", "file", f, "err", err)
			continue
		}
		s.entries[e.MatchID] = &e
	}
	return s, nil
}

func (s *Spool) path(matchID string) string {
	// Encoded: a match id may be "..".
	return filepath.Join(s.cfg.Dir, base64.RawURLEncoding.EncodeToString([]byte(matchID))+".json")
}

// Add persists a finished match before returning, then schedules the upload.
// The entry is kept in memory even when the disk write fails.
func (s *Spool) Add(r replay.Record) error {
	if !r.Started && !r.Verified {
		return nil // nothing anyone asked for
	}
	hash, err := r.Descriptor.Hash()
	if err != nil {
		return fmt.Errorf("delivery: %w", err)
	}
	res := Result{
		MatchID: r.MatchID, Reason: r.Reason, WinnerTeam: r.WinnerTeam, WinReason: r.WinReason,
		Tick: r.EndTick, Hash: r.FinalHash, Started: r.Started, EndedAtUnixMs: r.EndedAt.UnixMilli(),
		DescriptorHash: hash, Desyncs: r.Desyncs, LockedSlots: []int{},
	}
	if r.Started {
		res.StartedAtUnixMs = r.StartedAt.UnixMilli()
	}
	if res.Desyncs == nil {
		res.Desyncs = []replay.Desync{}
	}
	for _, v := range r.LockedSlots {
		res.LockedSlots = append(res.LockedSlots, int(v))
	}
	e := &entry{MatchID: r.MatchID, QueuedAt: time.Now().UnixMilli()}
	if e.Result, err = json.Marshal(res); err != nil {
		return fmt.Errorf("delivery: %w", err)
	}
	var encodeErr error
	if r.Started {
		if e.Replay, e.ContentType, encodeErr = s.cfg.Encoder.Encode(r); encodeErr != nil {
			encodeErr = fmt.Errorf("delivery: encode replay: %w", encodeErr)
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var writeErr error
	if s.cfg.Dir != "" {
		writeErr = s.write(e)
	}
	if s.cfg.APIURL == "" {
		if s.cfg.Dir == "" {
			s.log.Debug("replay discarded: no spool dir or api", "match", r.MatchID)
		}
		return errors.Join(encodeErr, writeErr)
	}
	s.entries[e.MatchID] = e
	select {
	case s.wake <- struct{}{}:
	default:
	}
	return errors.Join(encodeErr, writeErr)
}

// write replaces the entry's file atomically and durably.
func (s *Spool) write(e *entry) error {
	raw, err := json.Marshal(e)
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(s.cfg.Dir, "tmp-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(f.Name()) }()
	_, err = f.Write(raw)
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), s.path(e.MatchID))
}

// Depth is the number of matches still waiting for the api.
func (s *Spool) Depth() int {
	if s.cfg.APIURL == "" {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.entries)
}

// OldestAge is how long the oldest waiting match has been queued.
func (s *Spool) OldestAge() time.Duration {
	if s.cfg.APIURL == "" {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var oldest int64
	for _, e := range s.entries {
		if oldest == 0 || e.QueuedAt < oldest {
			oldest = e.QueuedAt
		}
	}
	if oldest == 0 {
		return 0
	}
	return time.Since(time.UnixMilli(oldest))
}

// Failures counts failed upload requests.
func (s *Spool) Failures() uint64 { return s.failures.Load() }

// Run uploads until ctx is done.
func (s *Spool) Run(ctx context.Context) {
	if s.cfg.APIURL == "" {
		return
	}
	tick := time.NewTicker(min(s.cfg.MinBackoff, time.Second))
	defer tick.Stop()
	for {
		for _, e := range s.due(time.Now()) {
			s.attempt(ctx, e)
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		case <-s.wake:
		}
	}
}

func (s *Spool) due(now time.Time) []*entry {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []*entry
	for _, e := range s.entries {
		if !e.next.After(now) {
			out = append(out, e)
		}
	}
	return out
}

// attempt sends what is still outstanding. Only the Run goroutine mutates an
// entry after Add; Add replaces entries rather than editing them.
func (s *Spool) attempt(ctx context.Context, e *entry) {
	id := url.PathEscape(e.MatchID)
	progressed, retry := false, false
	send := func(method, path, contentType string, body []byte) bool {
		if err := s.send(ctx, method, path, contentType, body); err != nil {
			s.failures.Add(1)
			s.log.Warn("upload failed", "match", e.MatchID, "path", path, "err", err)
			retry = retry || !permanent(err)
			return false
		}
		progressed = true
		return true
	}
	if e.Result != nil && send(http.MethodPost, "/v1/matches/"+id+"/result", "application/json", e.Result) {
		e.Result = nil
	}
	if e.Replay != nil && send(http.MethodPut, "/v1/replays/"+id, e.ContentType, e.Replay) {
		e.Replay = nil
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.entries[e.MatchID] != e {
		return // replaced meanwhile
	}
	if e.Result == nil && e.Replay == nil {
		delete(s.entries, e.MatchID)
		if s.cfg.Dir != "" {
			if err := os.Remove(s.path(e.MatchID)); err != nil && !errors.Is(err, os.ErrNotExist) {
				s.log.Error("remove spool file", "match", e.MatchID, "err", err)
			}
		}
		s.log.Info("match delivered", "match", e.MatchID)
		return
	}
	if !retry {
		delete(s.entries, e.MatchID)
		if err := s.deadLetter(e); err != nil {
			s.log.Error("dead-letter match", "match", e.MatchID, "err", err)
			return
		}
		s.log.Error("match refused by the api, dead-lettered", "match", e.MatchID)
		return
	}
	if progressed && s.cfg.Dir != "" {
		if err := s.write(e); err != nil {
			s.log.Error("update spool file", "match", e.MatchID, "err", err)
		}
	}
	e.backoff = min(max(e.backoff*2, s.cfg.MinBackoff), s.cfg.MaxBackoff)
	e.next = time.Now().Add(e.backoff)
}

// deadLetter keeps what the api refused. Without a directory it is dropped.
func (s *Spool) deadLetter(e *entry) error {
	if s.cfg.Dir == "" {
		return nil
	}
	dir := filepath.Join(s.cfg.Dir, deadDir)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if err := s.write(e); err != nil {
		return err
	}
	return os.Rename(s.path(e.MatchID), filepath.Join(dir, filepath.Base(s.path(e.MatchID))))
}

// send succeeds on 2xx, or 409: an earlier attempt already stored it.
func (s *Spool) send(ctx context.Context, method, path, contentType string, body []byte) error {
	req, err := http.NewRequestWithContext(ctx, method, s.cfg.APIURL+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", contentType)
	if s.cfg.ServiceToken != "" {
		req.Header.Set("Authorization", "Bearer "+s.cfg.ServiceToken)
	}
	resp, err := s.cfg.Client.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode/100 == 2 || resp.StatusCode == http.StatusConflict {
		return nil
	}
	return statusError(resp.StatusCode)
}
