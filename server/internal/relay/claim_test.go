package relay

import (
	"errors"
	"testing"
	"time"

	"github.com/orteez/faultline/server/internal/protocol"
)

func claimRoom(t *testing.T) (*Room, *FakeClock) {
	t.Helper()
	clk := NewFakeClock(t0)
	return NewRoom("m", Config{}, clk), clk
}

func claim0(t *testing.T, r *Room) protocol.Welcome {
	t.Helper()
	w, err := r.Join(hello(), 0)
	if err != nil {
		t.Fatal(err)
	}
	return w
}

func claimed0(t *testing.T, r *Room, when string) {
	t.Helper()
	if _, err := r.Join(hello(), 0); !errors.Is(err, protocol.RejectSlotClaimed) {
		t.Fatalf("%s: claim = %v, want slot_claimed", when, err)
	}
}

func resumeWith(r *Room, token string) (CatchUp, error) {
	h := hello()
	h.Resume, h.ResumeToken = true, token
	return r.Rejoin(h, 0)
}

func TestTicketClaimsUntilConfirmed(t *testing.T) {
	r, _ := claimRoom(t)
	first := claim0(t, r)
	r.Disconnect(0)
	second := claim0(t, r)
	if second.PlayerID != first.PlayerID || second.ResumeToken == first.ResumeToken {
		t.Fatalf("second claim = %+v, first %+v", second, first)
	}
	r.Confirm(0)
	claimed0(t, r, "after Confirm")
	r.Disconnect(0)
	claimed0(t, r, "disconnected")

	r, clk := claimRoom(t)
	claim0(t, r)
	if _, err := r.Join(hello(), 1); err != nil {
		t.Fatal(err)
	}
	r.Confirm(0)
	r.Confirm(1)
	openGate(t, r)
	step(r, clk)
	claimed0(t, r, "running")
}

func TestResumeConfirms(t *testing.T) {
	r, _ := claimRoom(t)
	w := claim0(t, r)
	if _, err := resumeWith(r, w.ResumeToken); err != nil {
		t.Fatal(err)
	}
	claimed0(t, r, "after a resume")
	// That resume's welcome is lost: the token it presented still works.
	if _, err := resumeWith(r, w.ResumeToken); err != nil {
		t.Fatalf("presented token: %v", err)
	}
}

func TestSecondClaimKeepsTheTokenBefore(t *testing.T) {
	for _, tc := range []struct {
		name            string
		which           int
		confirm, resume bool
	}{
		{"old token, unconfirmed", 0, false, true},
		{"new token, unconfirmed", 1, false, true},
		{"old token, confirmed", 0, true, false},
		{"new token, confirmed", 1, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r, _ := claimRoom(t)
			tokens := []string{claim0(t, r).ResumeToken, claim0(t, r).ResumeToken}
			if tc.confirm {
				r.Confirm(0)
			}
			_, err := resumeWith(r, tokens[tc.which])
			if tc.resume && err != nil {
				t.Fatal(err)
			}
			if !tc.resume && !errors.Is(err, protocol.RejectBadResumeToken) {
				t.Fatalf("resume = %v", err)
			}
		})
	}
}

func TestNewClaimsDoNotExtendForming(t *testing.T) {
	r, clk := claimRoom(t)
	claim0(t, r)
	for range 5 {
		clk.Advance(10 * time.Second)
		claim0(t, r)
		if evs := r.Tick(); evs != nil {
			t.Fatalf("events %v", evs)
		}
	}
	clk.Advance(10 * time.Second)
	evs := r.Tick()
	if r.Phase() != PhaseEnded || len(evs) != 1 {
		t.Fatalf("phase %v, events %v", r.Phase(), evs)
	}
}
