package api

// Relay uploads (ADR-0028 §7, ADR-0030 §5): service token only, for a known
// match, write-once. Player uploads are separate and never official.

import (
	"bytes"
	"compress/gzip"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"

	"github.com/orteez/faultline/server/internal/delivery"
	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/replay"
	"github.com/orteez/faultline/server/internal/store"
)

const (
	// playerReplayPrefix starts the id of every player upload. Official replays
	// are stored under their match id.
	playerReplayPrefix = "u_"
	maxResultBytes     = 64 << 10
	jsonType           = "application/json"
	binaryType         = "application/octet-stream"
)

var resultReasons = []string{
	protocol.EndResult, protocol.EndUnresolved, protocol.EndAbandoned, protocol.EndDesync,
	protocol.EndTimeLimit, protocol.EndRelayShutdown, "setup_mismatch",
}

// isService reports whether r carries the service token. Without a configured
// token nothing does.
func (s *Server) isService(r *http.Request) bool {
	tok, ok := bearer(r)
	return ok && s.cfg.ServiceToken != "" && subtle.ConstantTimeCompare([]byte(tok), []byte(s.cfg.ServiceToken)) == 1
}

// knownMatch writes the error response itself when it returns false.
func (s *Server) knownMatch(w http.ResponseWriter, r *http.Request) (store.Match, protocol.MatchDescriptor, uint32, bool) {
	if !s.isService(r) {
		writeError(w, http.StatusUnauthorized, "invalid_token")
		return store.Match{}, protocol.MatchDescriptor{}, 0, false
	}
	m, err := s.matches.Get(r.Context(), r.PathValue("id"))
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "match_not_found")
		return m, protocol.MatchDescriptor{}, 0, false
	}
	if err != nil {
		s.writeStoreError(w, err)
		return m, protocol.MatchDescriptor{}, 0, false
	}
	d, hash, err := descriptorOf(m)
	if err != nil {
		s.writeStoreError(w, err)
		return m, d, 0, false
	}
	return m, d, hash, true
}

func (s *Server) handleResult(w http.ResponseWriter, r *http.Request) {
	m, _, hash, ok := s.knownMatch(w, r)
	if !ok {
		return
	}
	var res delivery.Result
	if err := decodeOptionalJSON(r, &res, maxResultBytes); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	switch {
	case res.MatchID != m.ID, res.DescriptorHash != hash:
		writeError(w, http.StatusBadRequest, "match_mismatch")
		return
	case !slices.Contains(resultReasons, res.Reason), res.WinnerTeam < -1, int(res.WinnerTeam) >= protocol.MaxSlots:
		writeError(w, http.StatusBadRequest, "invalid_result")
		return
	}
	desyncs, err := json.Marshal(res.Desyncs)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "encode_error")
		return
	}
	err = s.matches.RecordResult(r.Context(), m.ID, store.Result{
		WinnerTeam: int(res.WinnerTeam), Reason: res.Reason, WinReason: res.WinReason, Tick: int64(res.Tick),
		Hash: res.Hash, EndedAt: res.EndedAtUnixMs / 1000, Started: res.Started,
		StartedAt: res.StartedAtUnixMs / 1000, Desyncs: desyncs, LockedSlots: res.LockedSlots,
	})
	if errors.Is(err, store.ErrExists) {
		writeError(w, http.StatusConflict, "already_recorded")
		return
	}
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"matchId": m.ID})
}

var errReplayTooLarge = errors.New("replay expands too far")

// decodeReplayUpload gunzips and strictly decodes an FLR2 upload. The output is
// capped, so a gzip bomb costs no more than the largest real replay.
func decodeReplayUpload(data []byte) (protocol.Replay, error) {
	zr, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return protocol.Replay{}, err
	}
	raw, err := io.ReadAll(io.LimitReader(zr, protocol.MaxReplayBytes+1))
	if err != nil {
		return protocol.Replay{}, err
	}
	if len(raw) > protocol.MaxReplayBytes {
		return protocol.Replay{}, errReplayTooLarge
	}
	return protocol.DecodeReplay(raw)
}

func (s *Server) handlePutReplay(w http.ResponseWriter, r *http.Request) {
	m, _, hash, ok := s.knownMatch(w, r)
	if !ok {
		return
	}
	if ct, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";"); strings.TrimSpace(ct) != replay.ContentType {
		writeError(w, http.StatusUnsupportedMediaType, "unsupported_media_type")
		return
	}
	data, ok := readReplayBody(w, r, s.cfg.MaxServiceReplayBytes)
	if !ok {
		return
	}
	rep, err := decodeReplayUpload(data)
	if errors.Is(err, errReplayTooLarge) {
		writeError(w, http.StatusRequestEntityTooLarge, "replay_too_large")
		return
	}
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid_replay")
		return
	}
	if h, err := rep.Descriptor.Hash(); err != nil || h != hash {
		writeError(w, http.StatusBadRequest, "match_mismatch")
		return
	}
	err = s.blobs.Create(r.Context(), store.KindReplay, m.ID, store.Blob{Data: data, ContentType: replay.ContentType})
	if errors.Is(err, store.ErrExists) {
		writeError(w, http.StatusConflict, "already_recorded")
		return
	}
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	writeReplayStored(w, m.ID, len(data), true)
}

func readReplayBody(w http.ResponseWriter, r *http.Request, maxBytes int64) ([]byte, bool) {
	data, _, err := readLimitedBody(r, maxBytes, binaryType)
	if errors.Is(err, errBodyTooLarge) {
		writeError(w, http.StatusRequestEntityTooLarge, "replay_too_large")
		return nil, false
	}
	if err != nil {
		writeError(w, http.StatusBadRequest, "read_error")
		return nil, false
	}
	return data, true
}

func writeReplayStored(w http.ResponseWriter, id string, size int, official bool) {
	writeJSON(w, http.StatusCreated, map[string]any{
		"id": id, "url": "/v1/replays/" + id, "bytes": size, "official": official,
	})
}

// playerContentType never echoes the uploader's type: a replay served from this
// origin must not be able to claim to be HTML.
func playerContentType(data []byte, declared string) string {
	ct, _, _ := strings.Cut(declared, ";")
	switch {
	case strings.TrimSpace(ct) == replay.ContentType && bytes.HasPrefix(data, []byte{0x1f, 0x8b}):
		return replay.ContentType
	case json.Valid(data):
		return jsonType
	}
	return binaryType
}

func (s *Server) handlePostReplay(w http.ResponseWriter, r *http.Request) {
	if _, err := s.guest(r); err != nil {
		writeError(w, http.StatusUnauthorized, "invalid_token")
		return
	}
	data, ok := readReplayBody(w, r, s.cfg.MaxReplayBytes)
	if !ok {
		return
	}
	blob := store.Blob{Data: data, ContentType: playerContentType(data, r.Header.Get("Content-Type"))}
	for range 32 {
		suffix, err := randomAlphabet(base62Alphabet, replayShortIDLen)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "entropy_error")
			return
		}
		id := playerReplayPrefix + suffix
		err = s.blobs.Create(r.Context(), store.KindPlayer, id, blob)
		if errors.Is(err, store.ErrExists) {
			continue
		}
		if err != nil {
			s.writeStoreError(w, err)
			return
		}
		writeReplayStored(w, id, len(data), false)
		return
	}
	writeError(w, http.StatusInternalServerError, "replay_id_exhausted")
}

func (s *Server) handleGetReplay(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !store.ValidID(id) {
		writeError(w, http.StatusBadRequest, "invalid_replay_id")
		return
	}
	kind := store.KindReplay
	if strings.HasPrefix(id, playerReplayPrefix) {
		kind = store.KindPlayer
	}
	blob, err := s.blobs.Get(r.Context(), kind, id)
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "replay_not_found")
		return
	}
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	// Blobs stored before player uploads were sniffed may carry any type.
	ct := blob.ContentType
	if ct != replay.ContentType && ct != jsonType {
		ct = binaryType
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(blob.Data)
}
