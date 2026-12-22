package store

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
)

// MatchLogName is the append-only NDJSON file in the data dir.
const MatchLogName = "matches.ndjson"

// logLine is one NDJSON line: a match or a result.
type logLine struct {
	Match  *Match  `json:"match,omitempty"`
	ID     string  `json:"id,omitempty"`
	Result *Result `json:"result,omitempty"`
}

type span struct {
	off int64
	n   int
}

type matchSpans struct{ match, result span }

// FileMatchStore appends matches and results to an NDJSON file. Only file
// offsets of the most recent matches are held in memory, and the file is
// rewritten without the older ones once they outnumber the retention.
type FileMatchStore struct {
	mu        sync.Mutex
	dir       string
	f         *os.File
	size      int64
	stale     int // matches in the file that left the index
	retention int
	index     map[string]matchSpans
	order     []string // oldest first
}

// OpenFileMatchStore opens or creates the log in dir. A partial last line left
// by a crash is cut off. The caller holds the data dir lock (LockDir).
func OpenFileMatchStore(dir string, o Options) (*FileMatchStore, error) {
	o = o.withDefaults(DefaultQuotaBytes)
	f, err := os.OpenFile(filepath.Join(dir, MatchLogName), os.O_RDWR|os.O_CREATE, 0o644)
	if err != nil {
		return nil, fmt.Errorf("store: open match log: %w", err)
	}
	s := &FileMatchStore{dir: dir, f: f, retention: o.MatchRetention, index: make(map[string]matchSpans)}
	if err := s.load(); err != nil {
		_ = f.Close()
		return nil, err
	}
	s.compactLocked()
	return s, nil
}

func (s *FileMatchStore) load() error {
	r := bufio.NewReader(s.f)
	for {
		raw, err := r.ReadBytes('\n')
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return fmt.Errorf("store: read match log: %w", err)
		}
		at := span{off: s.size, n: len(raw)}
		s.size += int64(len(raw))
		var line logLine
		if json.Unmarshal(raw, &line) != nil {
			continue // skip a damaged line, keep the rest
		}
		switch {
		case line.Match != nil:
			s.addMatch(line.Match.ID, at)
		case line.Result != nil:
			if e, ok := s.index[line.ID]; ok {
				e.result = at
				s.index[line.ID] = e
			}
		}
	}
	if err := s.f.Truncate(s.size); err != nil {
		return fmt.Errorf("store: trim match log: %w", err)
	}
	return nil
}

func (s *FileMatchStore) addMatch(id string, at span) {
	if _, ok := s.index[id]; !ok {
		s.order = append(s.order, id)
	}
	s.index[id] = matchSpans{match: at}
	if len(s.order) > s.retention {
		delete(s.index, s.order[0])
		s.order = s.order[1:]
		s.stale++
	}
}

// compactLocked rewrites the log once it is mostly stale. A failure keeps the
// old file and is tried again after as many matches have gone stale.
func (s *FileMatchStore) compactLocked() {
	if s.stale <= s.retention {
		return
	}
	s.stale = 0
	tmp, err := os.CreateTemp(s.dir, tmpPrefix+"matches-*")
	if err != nil {
		return
	}
	index := make(map[string]matchSpans, len(s.order))
	var size int64
	copyLine := func(at span) (span, error) {
		if at.n == 0 {
			return at, nil
		}
		raw := make([]byte, at.n)
		if _, err := s.f.ReadAt(raw, at.off); err != nil {
			return span{}, err
		}
		if _, err := tmp.WriteAt(raw, size); err != nil {
			return span{}, err
		}
		moved := span{off: size, n: at.n}
		size += int64(at.n)
		return moved, nil
	}
	for _, id := range s.order {
		var e matchSpans
		if e.match, err = copyLine(s.index[id].match); err != nil {
			break
		}
		if e.result, err = copyLine(s.index[id].result); err != nil {
			break
		}
		index[id] = e
	}
	if err == nil {
		err = tmp.Chmod(0o644)
	}
	if err == nil {
		err = tmp.Sync()
	}
	if err == nil {
		err = os.Rename(tmp.Name(), filepath.Join(s.dir, MatchLogName))
	}
	if err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmp.Name())
		return
	}
	_ = s.f.Close()
	s.f, s.size, s.index = tmp, size, index
}

func (s *FileMatchStore) appendLocked(line logLine) (span, error) {
	raw, err := json.Marshal(line)
	if err != nil {
		return span{}, fmt.Errorf("store: encode match log line: %w", err)
	}
	raw = append(raw, '\n')
	at := span{off: s.size, n: len(raw)}
	if _, err := s.f.WriteAt(raw, s.size); err != nil {
		_ = s.f.Truncate(s.size)
		return span{}, fmt.Errorf("store: append match log: %w", err)
	}
	if err := s.f.Sync(); err != nil {
		_ = s.f.Truncate(s.size)
		return span{}, fmt.Errorf("store: sync match log: %w", err)
	}
	s.size += int64(len(raw))
	return at, nil
}

func (s *FileMatchStore) readLocked(at span) (logLine, error) {
	raw := make([]byte, at.n)
	var line logLine
	if _, err := s.f.ReadAt(raw, at.off); err != nil {
		return line, fmt.Errorf("store: read match log: %w", err)
	}
	if err := json.Unmarshal(raw, &line); err != nil {
		return line, fmt.Errorf("store: decode match log line: %w", err)
	}
	return line, nil
}

// Create implements MatchStore.
func (s *FileMatchStore) Create(_ context.Context, m Match) error {
	if !ValidID(m.ID) {
		return ErrInvalidID
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.index[m.ID]; ok {
		return ErrExists
	}
	m.Result = nil
	at, err := s.appendLocked(logLine{Match: &m})
	if err != nil {
		return err
	}
	s.addMatch(m.ID, at)
	s.compactLocked()
	return nil
}

// Get implements MatchStore.
func (s *FileMatchStore) Get(_ context.Context, id string) (Match, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.index[id]
	if !ok {
		return Match{}, ErrNotFound
	}
	line, err := s.readLocked(e.match)
	if err != nil || line.Match == nil {
		return Match{}, errors.Join(errors.New("store: bad match record"), err)
	}
	m := *line.Match
	if e.result.n > 0 {
		res, err := s.readLocked(e.result)
		if err != nil {
			return Match{}, err
		}
		m.Result = res.Result
	}
	return m, nil
}

// RecordResult implements MatchStore.
func (s *FileMatchStore) RecordResult(_ context.Context, id string, r Result) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.index[id]
	if !ok {
		return ErrNotFound
	}
	if e.result.n > 0 {
		return ErrExists
	}
	at, err := s.appendLocked(logLine{ID: id, Result: &r})
	if err != nil {
		return err
	}
	e.result = at
	s.index[id] = e
	return nil
}

// Close closes the log file.
func (s *FileMatchStore) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.f.Close()
}
