package api

// Match formation (ADR-0026 §2): lobbies and the quick-play queue collect the
// slots, launch freezes one MatchDescriptor, and only then are play tickets
// issued (ADR-0028), each carrying that descriptor.

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"

	"github.com/orteez/faultline/server/internal/auth"
	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/store"
)

var defaultMaps = map[string]string{
	protocol.Mode1v1: "sunlit-canyon", protocol.Mode2v2: "snow-ridge",
	protocol.Mode3v3: "overgrown-city", protocol.ModeCoop: "snow-ridge",
}

// setup is what every member of a match agrees on before launch.
type setup struct {
	mapID     string
	mode      string
	disasters string
	fog       bool
	players   int
	versions  Versions
}

// newSetup applies defaults and validates. players is 0 unless the caller chose
// it, which only coop allows to differ from the mode's size. The error is the
// response code.
func newSetup(mode, mapID, disasters string, players int, v Versions) (setup, string) {
	s := setup{mode: strings.TrimSpace(mode), mapID: strings.TrimSpace(mapID), disasters: disasters, versions: v}
	if s.mode == "" {
		s.mode = defaultMode
	}
	switch s.mode {
	case protocol.Mode1v1:
		s.players = 2
	case protocol.Mode2v2:
		s.players = 4
	case protocol.Mode3v3:
		s.players = 6
	case protocol.ModeCoop:
		s.players = 2
		if players != 0 {
			s.players = players
		}
	default:
		return s, "invalid_mode"
	}
	if s.mapID == "" {
		s.mapID = defaultMaps[s.mode]
	}
	m, ok := shippedMaps[s.mapID]
	if !ok {
		return s, "unknown_map"
	}
	if (players != 0 && players != s.players) || s.players < 1 || s.players > protocol.MaxSlots {
		return s, "invalid_max_players"
	}
	if s.players > m.players {
		return s, "map_too_small"
	}
	switch s.disasters {
	case "":
		s.disasters = "off"
	case "off", "light", "chaos":
	default:
		return s, "invalid_disasters"
	}
	if v.Sim < 0 || int64(v.Sim) > int64(^uint32(0)) {
		return s, "invalid_versions"
	}
	return s, ""
}

// team of a slot. In coop the humans are team 0 and the bots they fight team 1.
func (s setup) team(slot int, bot bool) int {
	if s.mode == protocol.ModeCoop {
		if bot {
			return 1
		}
		return 0
	}
	return slot % 2
}

// seat is one filled slot at launch. bot names its difficulty; "" is a human.
type seat struct{ leader, bot string }

// Bot difficulties a lobby may add (ADR-0032; bots are unranked only).
var botNames = map[string]bool{"easy": true, "normal": true, "hard": true, "brutal": true}

// descriptor freezes the setup with one seat per slot.
func (s setup) descriptor(matchID string, seats []seat) (protocol.MatchDescriptor, []byte, error) {
	var seed [4]byte
	if _, err := rand.Read(seed[:]); err != nil {
		return protocol.MatchDescriptor{}, nil, err
	}
	d := protocol.MatchDescriptor{
		V: 1, MatchID: matchID, Mode: s.mode, Seed: binary.LittleEndian.Uint32(seed[:]),
		Versions: protocol.MatchVersions{
			Sim: uint32(s.versions.Sim), Protocol: uint32(s.versions.Protocol), Content: s.versions.Content,
		},
		Map: protocol.MatchMap{ID: s.mapID, Hash: shippedMaps[s.mapID].hash},
		Rules: protocol.MatchRules{
			Disasters: s.disasters, Fog: s.fog, StartingSupply: startingSupply, AllowUnitlessTerraform: allowUnitlessTerraform,
		},
	}
	for i, st := range seats {
		slot := protocol.MatchSlot{
			Slot: uint8(i), Team: uint8(s.team(i, st.bot != "")), Leader: st.leader, Controller: protocol.ControllerHuman,
		}
		if st.bot != "" {
			slot.Controller, slot.Bot = protocol.ControllerBot, st.bot
		}
		d.Slots = append(d.Slots, slot)
	}
	raw, err := d.Encode()
	return d, raw, err
}

// freeze builds the descriptor and records the match. No ticket may be issued
// unless it succeeds: results and replays are accepted only for known matches.
func (s *Server) freeze(ctx context.Context, matchID string, st setup, seats []seat) (*protocol.MatchDescriptor, error) {
	d, raw, err := st.descriptor(matchID, seats)
	if err != nil {
		return nil, err
	}
	err = s.matches.Create(ctx, store.Match{
		ID: matchID, MapID: st.mapID, Mode: st.mode, MaxPlayers: st.players,
		Versions: store.Versions(st.versions), CreatedAt: s.now().Unix(), Descriptor: raw,
	})
	if err != nil {
		return nil, err
	}
	return &d, nil
}

// grant is what a client needs to connect to the relay.
type grant struct {
	RelayURL   string                    `json:"relayUrl"`
	Descriptor *protocol.MatchDescriptor `json:"descriptor"`
	Ticket     string                    `json:"ticket"`
	ExpiresAt  int64                     `json:"expiresAt"`
}

// playGrant signs a fresh play ticket. A ticket claims only its own slot, and
// none once the player there has spoken (ADR-0037), so issuing again for the
// same member is harmless.
func (s *Server) playGrant(accountID string, slot int, d *protocol.MatchDescriptor) (*grant, error) {
	ticket, exp, err := s.tickets.SignPlay(accountID, slot, *d)
	if err != nil {
		return nil, err
	}
	return &grant{RelayURL: s.cfg.RelayURL, Descriptor: d, Ticket: ticket, ExpiresAt: exp}, nil
}

// guest returns the caller's guest identity, which must be a valid bearer token.
func (s *Server) guest(r *http.Request) (auth.GuestClaims, error) {
	tok, ok := bearer(r)
	if !ok {
		return auth.GuestClaims{}, auth.ErrMalformedToken
	}
	return s.signer.VerifyGuest(tok)
}

func bearer(r *http.Request) (string, bool) {
	scheme, tok, ok := strings.Cut(strings.TrimSpace(r.Header.Get("Authorization")), " ")
	tok = strings.TrimSpace(tok)
	return tok, ok && strings.EqualFold(scheme, "Bearer") && tok != ""
}

func (s *Server) handleSpectate(w http.ResponseWriter, r *http.Request) {
	claims, err := s.guest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "invalid_token")
		return
	}
	m, err := s.matches.Get(r.Context(), r.PathValue("id"))
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "match_not_found")
		return
	}
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	if m.Result != nil {
		writeError(w, http.StatusConflict, "match_ended")
		return
	}
	d, err := protocol.ParseDescriptor(m.Descriptor)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	ticket, exp, err := s.tickets.SignSpectate(claims.AccountID, d)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "signing_error")
		return
	}
	writeJSON(w, http.StatusOK, struct {
		MatchID string `json:"matchId"`
		grant
	}{d.MatchID, grant{RelayURL: s.cfg.RelayURL, Descriptor: &d, Ticket: ticket, ExpiresAt: exp}})
}

// descriptorOf returns the stored descriptor bytes of a match.
func descriptorOf(m store.Match) (protocol.MatchDescriptor, uint32, error) {
	d, err := protocol.ParseDescriptor(json.RawMessage(slices.Clone(m.Descriptor)))
	if err != nil {
		return d, 0, err
	}
	h, err := d.Hash()
	return d, h, err
}
