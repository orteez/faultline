package api

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/orteez/faultline/server/internal/auth"
	"github.com/orteez/faultline/server/internal/delivery"
	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/replay"
)

const testServiceToken = "test-service-token"

var (
	testTicketKey = ed25519.NewKeyFromSeed(bytes.Repeat([]byte{7}, ed25519.SeedSize))
	testVersions  = Versions{Sim: 7, Protocol: protocol.ProtocolVersion, Content: 42}
	serviceAuth   = map[string]string{"Authorization": "Bearer " + testServiceToken}
)

func testVerifier(t *testing.T, now time.Time) *auth.TicketVerifier {
	t.Helper()
	v, err := auth.NewTicketVerifier([]ed25519.PublicKey{testTicketKey.Public().(ed25519.PublicKey)},
		auth.WithTicketClock(func() time.Time { return now }))
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func guestAuth(t *testing.T, account, name string, now time.Time) map[string]string {
	t.Helper()
	tok, _, err := auth.NewSigner([]byte("test-api-secret"), auth.WithClock(func() time.Time { return now })).SignGuest(account, name)
	if err != nil {
		t.Fatal(err)
	}
	return map[string]string{"Authorization": "Bearer " + tok}
}

// verifyTicket checks the response's ticket and that it carries exactly the
// response's descriptor.
func verifyTicket(t *testing.T, v *auth.TicketVerifier, resp map[string]any, kind string) auth.Ticket {
	t.Helper()
	ticket, err := v.Verify(resp["ticket"].(string), resp["matchId"].(string))
	if err != nil {
		t.Fatalf("ticket: %v", err)
	}
	raw, err := json.Marshal(resp["descriptor"])
	if err != nil {
		t.Fatal(err)
	}
	d, err := protocol.ParseDescriptor(raw)
	if err != nil || ticket.Kind != kind || !reflect.DeepEqual(d, ticket.Descriptor) {
		t.Fatalf("ticket %+v does not match descriptor %s: %v", ticket, raw, err)
	}
	return ticket
}

func upload(srv *Server, method, path string, body []byte, headers map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, bytes.NewReader(body))
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	return rec
}

func TestLobbyPickReadyLaunch(t *testing.T) {
	srv, clock := newClockServer(t, func(cfg *Config) { cfg.RelayURL = "wss://relay.example/ws" })
	verifier := testVerifier(t, clock.Now())
	host, joiner := guestAuth(t, "g_host", "Host", clock.Now()), guestAuth(t, "g_join", "Join", clock.Now())
	call := func(method, path string, body any, who map[string]string, status int) map[string]any {
		t.Helper()
		return wantStatus(t, doJSON(t, srv, method, path, body, who), status)
	}
	wantError := func(resp map[string]any, code string) {
		t.Helper()
		if resp["error"] != code {
			t.Fatalf("error = %v, want %s", resp["error"], code)
		}
	}

	create := map[string]any{"versions": testVersions, "leader": "mara", "disasters": "light"}
	wantError(call("POST", "/v1/matches", create, nil, http.StatusUnauthorized), "invalid_token")
	for code, bad := range map[string]map[string]any{
		"invalid_leader":    {"versions": testVersions, "leader": "bob"},
		"unknown_map":       {"versions": testVersions, "mapId": "nowhere"},
		"map_too_small":     {"versions": testVersions, "mode": "2v2", "mapId": "sunlit-canyon"},
		"invalid_mode":      {"versions": testVersions, "mode": "custom"},
		"invalid_disasters": {"versions": testVersions, "disasters": "lots"},
	} {
		wantError(call("POST", "/v1/matches", bad, host, http.StatusBadRequest), code)
	}
	wantError(call("POST", "/v1/matches", map[string]any{"versions": Versions{Protocol: 2}}, host, http.StatusConflict), "version_mismatch")

	lb := call("POST", "/v1/matches", create, host, http.StatusCreated)
	path := "/v1/matches/" + lb["joinCode"].(string)
	if lb["status"] != "open" || lb["mapId"] != "sunlit-canyon" || lb["yourSlot"] != float64(0) || lb["ticket"] != nil {
		t.Fatalf("lobby = %v", lb)
	}
	wantError(call("POST", path+"/launch", nil, host, http.StatusConflict), "not_ready")
	wantError(call("POST", path+"/ready", nil, joiner, http.StatusForbidden), "not_a_member")
	wantError(call("POST", path+"/join", map[string]any{"versions": Versions{Protocol: protocol.ProtocolVersion}}, joiner, http.StatusConflict), "version_mismatch")

	join := map[string]any{"versions": testVersions}
	call("POST", path+"/join", join, joiner, http.StatusOK)
	// Joining again is the same seat.
	if again := call("POST", path+"/join", join, joiner, http.StatusOK); again["yourSlot"] != float64(1) || again["playerCount"] != float64(2) {
		t.Fatalf("rejoin = %v", again)
	}
	wantError(call("POST", path+"/join", join, guestAuth(t, "g_3", "C", clock.Now()), http.StatusConflict), "match_full")
	call("POST", path+"/ready", map[string]any{"ready": true}, host, http.StatusOK)
	call("POST", path+"/ready", nil, joiner, http.StatusOK)
	// Picking again clears ready.
	call("POST", path+"/slot", map[string]any{"leader": "vex"}, joiner, http.StatusOK)
	wantError(call("POST", path+"/launch", nil, host, http.StatusConflict), "not_ready")
	wantError(call("POST", path+"/slot", map[string]any{"slot": 0}, joiner, http.StatusConflict), "slot_taken")
	call("POST", path+"/ready", nil, joiner, http.StatusOK)
	wantError(call("POST", path+"/launch", nil, joiner, http.StatusForbidden), "not_host")

	launched := call("POST", path+"/launch", nil, host, http.StatusOK)
	a := verifyTicket(t, verifier, launched, auth.KindPlay)
	polled := call("GET", path, nil, joiner, http.StatusOK)
	b := verifyTicket(t, verifier, polled, auth.KindPlay)
	if a.Slot != 0 || b.Slot != 1 || a.AccountID != "g_host" || !reflect.DeepEqual(a.Descriptor, b.Descriptor) {
		t.Fatalf("tickets = %+v / %+v", a, b)
	}
	d := a.Descriptor
	if d.Rules.Fog || lb["fog"] != false {
		t.Fatalf("fog on by default: %+v", d.Rules)
	}
	if d.Map.Hash != 0x3999d151 || d.Rules.Disasters != "light" || d.Slots[0].Leader != "mara" || d.Slots[1].Leader != "vex" ||
		d.Versions.Content != 42 || launched["relayUrl"] != "wss://relay.example/ws" || launched["status"] != "launched" {
		t.Fatalf("descriptor = %+v", d)
	}
	// Frozen: relaunching returns the same match, changes are refused and
	// outsiders get no ticket.
	if again := call("POST", path+"/launch", nil, host, http.StatusOK); !reflect.DeepEqual(again["descriptor"], launched["descriptor"]) {
		t.Fatalf("descriptor changed: %v", again["descriptor"])
	}
	wantError(call("POST", path+"/slot", map[string]any{"leader": "rook"}, joiner, http.StatusConflict), "already_launched")
	if anon := call("GET", path, nil, nil, http.StatusOK); anon["ticket"] != nil || anon["descriptor"] != nil {
		t.Fatalf("anonymous poll leaked a grant: %v", anon)
	}

	spectate := "/v1/matches/" + d.MatchID + "/spectate"
	wantError(call("POST", spectate, nil, nil, http.StatusUnauthorized), "invalid_token")
	wantError(call("POST", "/v1/matches/m_none/spectate", nil, host, http.StatusNotFound), "match_not_found")
	watch := call("POST", spectate, nil, guestAuth(t, "g_fan", "Fan", clock.Now()), http.StatusOK)
	verifyTicket(t, verifier, watch, auth.KindSpectate)
}

func TestLobbyLeaveAndTeamModes(t *testing.T) {
	srv, clock := newClockServer(t, nil)
	host, joiner := guestAuth(t, "g_host", "Host", clock.Now()), guestAuth(t, "g_join", "Join", clock.Now())
	for mode, want := range map[string]struct {
		players int
		mapID   string
	}{"1v1": {2, "sunlit-canyon"}, "2v2": {4, "snow-ridge"}, "3v3": {6, "overgrown-city"}, "coop": {2, "snow-ridge"}} {
		lb := wantStatus(t, doJSON(t, srv, "POST", "/v1/matches", map[string]any{"mode": mode, "versions": testVersions}, host), http.StatusCreated)
		if int(lb["maxPlayers"].(float64)) != want.players || lb["mapId"] != want.mapID {
			t.Fatalf("%s lobby = %v", mode, lb)
		}
	}
	lb := wantStatus(t, doJSON(t, srv, "POST", "/v1/matches", map[string]any{"versions": testVersions}, host), http.StatusCreated)
	path := "/v1/matches/" + lb["joinCode"].(string)
	wantStatus(t, doJSON(t, srv, "POST", path+"/join", map[string]any{"versions": testVersions}, joiner), http.StatusOK)
	wantStatus(t, doJSON(t, srv, "POST", path+"/leave", nil, host), http.StatusOK)
	left := wantStatus(t, doJSON(t, srv, "GET", path, nil, joiner), http.StatusOK)
	if left["playerCount"] != float64(1) || left["slots"].([]any)[1].(map[string]any)["host"] != true {
		t.Fatalf("after host left = %v", left)
	}
	wantStatus(t, doJSON(t, srv, "POST", path+"/leave", nil, joiner), http.StatusOK)
	wantStatus(t, doJSON(t, srv, "GET", path, nil, nil), http.StatusNotFound)
}

func TestLobbyBots(t *testing.T) {
	srv, clock := newClockServer(t, nil)
	verifier := testVerifier(t, clock.Now())
	host, joiner := guestAuth(t, "g_host", "Host", clock.Now()), guestAuth(t, "g_join", "Join", clock.Now())

	versus := wantStatus(t, doJSON(t, srv, "POST", "/v1/matches", map[string]any{"versions": testVersions}, host), http.StatusCreated)
	wantStatus(t, doJSON(t, srv, "POST", "/v1/matches/"+versus["joinCode"].(string)+"/bots", map[string]any{"slot": 1, "bot": "hard"}, host), http.StatusConflict)

	create := map[string]any{"mode": "coop", "maxPlayers": 4, "versions": testVersions}
	lb := wantStatus(t, doJSON(t, srv, "POST", "/v1/matches", create, host), http.StatusCreated)
	path := "/v1/matches/" + lb["joinCode"].(string)
	bot := func(slot int, name string, who map[string]string) *httptest.ResponseRecorder {
		return doJSON(t, srv, "POST", path+"/bots", map[string]any{"slot": slot, "bot": name}, who)
	}
	wantStatus(t, bot(2, "hard", host), http.StatusOK)
	wantStatus(t, bot(3, "easy", host), http.StatusOK)
	wantStatus(t, bot(0, "easy", host), http.StatusConflict) // the host's own seat
	wantStatus(t, bot(1, "rush", host), http.StatusBadRequest)
	wantStatus(t, doJSON(t, srv, "POST", path+"/join", map[string]any{"versions": testVersions}, joiner), http.StatusOK)
	wantStatus(t, bot(3, "", joiner), http.StatusForbidden)
	wantStatus(t, doJSON(t, srv, "POST", path+"/slot", map[string]any{"slot": 2}, joiner), http.StatusConflict)
	for _, who := range []map[string]string{host, joiner} {
		wantStatus(t, doJSON(t, srv, "POST", path+"/ready", nil, who), http.StatusOK)
	}
	launched := wantStatus(t, doJSON(t, srv, "POST", path+"/launch", nil, host), http.StatusOK)
	d := verifyTicket(t, verifier, launched, auth.KindPlay).Descriptor
	want := []struct {
		team       uint8
		controller string
		bot        string
	}{{0, "human", ""}, {0, "human", ""}, {1, "bot", "hard"}, {1, "bot", "easy"}}
	for i, w := range want {
		if s := d.Slots[i]; s.Team != w.team || s.Controller != w.controller || s.Bot != w.bot {
			t.Fatalf("slot %d = %+v", i, s)
		}
	}
}

func TestLobbyFog(t *testing.T) {
	srv, clock := newClockServer(t, nil)
	verifier := testVerifier(t, clock.Now())
	host, joiner := guestAuth(t, "g_host", "Host", clock.Now()), guestAuth(t, "g_join", "Join", clock.Now())
	create := map[string]any{"versions": testVersions, "fog": true}
	lb := wantStatus(t, doJSON(t, srv, "POST", "/v1/matches", create, host), http.StatusCreated)
	if lb["fog"] != true {
		t.Fatalf("lobby = %v", lb)
	}
	path := "/v1/matches/" + lb["joinCode"].(string)
	wantStatus(t, doJSON(t, srv, "POST", path+"/join", map[string]any{"versions": testVersions}, joiner), http.StatusOK)
	for _, who := range []map[string]string{host, joiner} {
		wantStatus(t, doJSON(t, srv, "POST", path+"/ready", nil, who), http.StatusOK)
	}
	launched := wantStatus(t, doJSON(t, srv, "POST", path+"/launch", nil, host), http.StatusOK)
	if d := verifyTicket(t, verifier, launched, auth.KindPlay).Descriptor; !d.Rules.Fog {
		t.Fatalf("rules = %+v", d.Rules)
	}
}

func TestQueueLeadersAndTeams(t *testing.T) {
	srv, clock := newClockServer(t, nil)
	verifier := testVerifier(t, clock.Now())
	leaders := []string{"terra", "rook", "kade", "sylva"}
	var ids []string
	var last map[string]any
	for i, leader := range leaders {
		status := http.StatusAccepted
		if i == 3 {
			status = http.StatusOK
		}
		last = wantStatus(t, doJSON(t, srv, "POST", "/v1/queue", map[string]any{"mode": "2v2", "leader": leader, "versions": testVersions},
			guestAuth(t, fmt.Sprintf("g_%d", i), "P", clock.Now())), status)
		if i < 3 {
			ids = append(ids, last["queueId"].(string))
		}
	}
	first := verifyTicket(t, verifier, last, auth.KindPlay)
	for i, id := range ids {
		got := verifyTicket(t, verifier, wantStatus(t, doJSON(t, srv, "GET", "/v1/queue/"+id, nil, nil), http.StatusOK), auth.KindPlay)
		slot := got.Descriptor.Slots[got.Slot]
		if got.Slot != i || first.Slot != 3 || slot.Leader != leaders[i] || int(slot.Team) != i%2 || !reflect.DeepEqual(got.Descriptor, first.Descriptor) {
			t.Fatalf("player %d ticket = %+v", i, got)
		}
	}
	wantStatus(t, doJSON(t, srv, "POST", "/v1/queue", map[string]any{"leader": "bob", "versions": testVersions}, nil), http.StatusBadRequest)
}

// record builds what the relay would hold after a 1v1 of d.
func record(d protocol.MatchDescriptor) replay.Record {
	return replay.Record{
		MatchID: d.MatchID, Descriptor: d, Verified: true, Started: true,
		StartedAt: time.Unix(1_800_000_000, 0), EndedAt: time.Unix(1_800_000_060, 0),
		Reason: protocol.EndResult, WinnerTeam: 1, WinReason: "elimination", EndTick: 100, FinalHash: 9,
		Hashes: []replay.Checkpoint{{Tick: 0, Hash: 1}, {Tick: 100, Hash: 9}},
	}
}

// launch records a 1v1 and returns its descriptor.
func launch(t *testing.T, srv *Server) protocol.MatchDescriptor {
	t.Helper()
	st, code := newSetup("", "", "", 0, testVersions)
	if code != "" {
		t.Fatal(code)
	}
	id, err := randomPrefixedHex("m_", 8)
	if err != nil {
		t.Fatal(err)
	}
	d, err := srv.freeze(context.Background(), id, st, []seat{{leader: "terra"}, {leader: "mara"}})
	if err != nil {
		t.Fatal(err)
	}
	return *d
}

func gzipped(t *testing.T, raw []byte) []byte {
	t.Helper()
	var out bytes.Buffer
	zw := gzip.NewWriter(&out)
	if _, err := zw.Write(raw); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func TestServiceResultAndReplayAreWriteOnce(t *testing.T) {
	dir := t.TempDir()
	srv, clock := newClockServer(t, func(cfg *Config) {
		cfg.DataDir = dir
		cfg.PostLimit = RateLimit{PerSecond: 1, Burst: 1}
	})
	d := launch(t, srv)
	hash, err := d.Hash()
	if err != nil {
		t.Fatal(err)
	}
	res := delivery.Result{
		MatchID: d.MatchID, Reason: protocol.EndResult, WinReason: "elimination", WinnerTeam: 1, Tick: 100, Hash: 9,
		Started: true, EndedAtUnixMs: 1_800_000_060_000, DescriptorHash: hash, LockedSlots: []int{},
	}
	body, err := json.Marshal(res)
	if err != nil {
		t.Fatal(err)
	}
	flr, ct, err := replay.FLR2{}.Encode(record(d))
	if err != nil {
		t.Fatal(err)
	}
	resultPath, replayPath := "/v1/matches/"+d.MatchID+"/result", "/v1/replays/"+d.MatchID
	headers := map[string]string{"Authorization": serviceAuth["Authorization"], "Content-Type": ct}
	player := guestAuth(t, "g_1", "P", clock.Now())
	player["Content-Type"] = ct

	for _, who := range []map[string]string{nil, player, {"Authorization": "Bearer wrong", "Content-Type": ct}} {
		req := map[string]string{"Content-Type": ct, "Authorization": who["Authorization"]}
		if rec := upload(srv, "PUT", replayPath, flr, req); rec.Code != http.StatusUnauthorized {
			t.Fatalf("PUT replay without service token = %d", rec.Code)
		}
	}
	wantStatus(t, upload(srv, "PUT", "/v1/replays/m_unknown", flr, headers), http.StatusNotFound)
	wantStatus(t, upload(srv, "PUT", replayPath, flr, serviceAuth), http.StatusUnsupportedMediaType)
	wantStatus(t, upload(srv, "PUT", replayPath, []byte("junk"), headers), http.StatusBadRequest)
	wantStatus(t, upload(srv, "PUT", replayPath, gzipped(t, make([]byte, protocol.MaxReplayBytes+1)), headers), http.StatusRequestEntityTooLarge)
	wantStatus(t, upload(srv, "PUT", replayPath, make([]byte, protocol.MaxReplayBytes+1), headers), http.StatusRequestEntityTooLarge)
	other := d
	other.Seed++
	wrong, _, err := replay.FLR2{}.Encode(record(other))
	if err != nil {
		t.Fatal(err)
	}
	wantStatus(t, upload(srv, "PUT", replayPath, wrong, headers), http.StatusBadRequest)
	wantStatus(t, upload(srv, "PUT", replayPath, flr, headers), http.StatusCreated)
	wantStatus(t, upload(srv, "PUT", replayPath, flr, headers), http.StatusConflict)

	// The relay is not rate limited.
	for _, status := range []int{http.StatusOK, http.StatusConflict, http.StatusConflict} {
		wantStatus(t, upload(srv, "POST", resultPath, body, serviceAuth), status)
	}
	wantStatus(t, upload(srv, "POST", resultPath, body, nil), http.StatusUnauthorized)

	got := upload(srv, "GET", replayPath, nil, nil)
	if got.Code != http.StatusOK || got.Header().Get("Content-Type") != replay.ContentType || !bytes.Equal(got.Body.Bytes(), flr) {
		t.Fatalf("GET replay = %d %v", got.Code, got.Header())
	}
	clock.Advance(time.Second) // the anonymous POST above used the only token
	wantStatus(t, doJSON(t, srv, "POST", "/v1/matches/"+d.MatchID+"/spectate", nil, guestAuth(t, "g_2", "F", clock.Now())), http.StatusConflict)

	// Both survive a restart, and stay write-once.
	if err := srv.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, d.MatchID+".bin")); err != nil {
		t.Fatal(err)
	}
	srv2, _ := newClockServer(t, func(cfg *Config) { cfg.DataDir = dir })
	wantStatus(t, upload(srv2, "POST", resultPath, body, serviceAuth), http.StatusConflict)
	wantStatus(t, upload(srv2, "PUT", replayPath, flr, headers), http.StatusConflict)
	m, err := srv2.matches.Get(context.Background(), d.MatchID)
	if err != nil || m.Result == nil || m.Result.WinnerTeam != 1 || m.Result.WinReason != "elimination" || m.Result.EndedAt != 1_800_000_060 {
		t.Fatalf("stored match = %+v, %v", m, err)
	}
}

func TestPlayerReplayUploads(t *testing.T) {
	srv, clock := newClockServer(t, func(cfg *Config) { cfg.MaxReplayBytes = 64 })
	player := guestAuth(t, "g_1", "P", clock.Now())
	wantStatus(t, upload(srv, "POST", "/v1/replays", []byte("x"), nil), http.StatusUnauthorized)
	wantStatus(t, upload(srv, "POST", "/v1/replays", []byte("x"), serviceAuth), http.StatusUnauthorized)
	wantStatus(t, upload(srv, "POST", "/v1/replays", make([]byte, 65), player), http.StatusRequestEntityTooLarge)

	for _, tc := range []struct{ body, declared, served string }{
		{"\x1f\x8bzip", replay.ContentType, replay.ContentType},
		{`{"seed":42}`, "text/html", "application/json"},
		{"<script>alert(1)</script>", "text/html", "application/octet-stream"},
	} {
		player["Content-Type"] = tc.declared
		created := wantStatus(t, upload(srv, "POST", "/v1/replays", []byte(tc.body), player), http.StatusCreated)
		id := created["id"].(string)
		if created["official"] != false || id[:2] != playerReplayPrefix || len(id) != 10 || created["url"] != "/v1/replays/"+id {
			t.Fatalf("created = %v", created)
		}
		got := upload(srv, "GET", "/v1/replays/"+id, nil, nil)
		if got.Body.String() != tc.body || got.Header().Get("Content-Type") != tc.served ||
			got.Header().Get("X-Content-Type-Options") != "nosniff" ||
			got.Header().Get("Cache-Control") != "public, max-age=31536000, immutable" {
			t.Fatalf("GET = %q %v", got.Body.String(), got.Header())
		}
	}
	wantStatus(t, doJSON(t, srv, "GET", "/v1/replays/missing_id", nil, nil), http.StatusNotFound)
	wantStatus(t, doJSON(t, srv, "GET", "/v1/replays/bad!id", nil, nil), http.StatusBadRequest)
}
