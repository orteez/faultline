package auth

import (
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/orteez/faultline/server/internal/protocol"
)

func ticketDescriptor() protocol.MatchDescriptor {
	return protocol.MatchDescriptor{
		V: 1, MatchID: "m1", Seed: 1, Mode: protocol.ModeCoop,
		Versions: protocol.MatchVersions{Sim: 1, Protocol: 3, Content: 2},
		Map:      protocol.MatchMap{ID: "map"},
		Rules:    protocol.MatchRules{Disasters: "off"},
		Slots: []protocol.MatchSlot{
			{Slot: 0, Leader: "terra", Controller: protocol.ControllerHuman},
			{Slot: 1, Team: 1, Leader: "mara", Controller: protocol.ControllerBot, Bot: "hard"},
		},
	}
}

func TestTickets(t *testing.T) {
	_, priv, _ := ed25519.GenerateKey(nil)
	oldPub, oldPriv, _ := ed25519.GenerateKey(nil)
	now := time.Unix(1000, 0)
	clock := WithTicketClock(func() time.Time { return now })
	signer, _ := NewTicketSigner(priv, clock)
	retiring, _ := NewTicketSigner(oldPriv, clock)
	v, err := NewTicketVerifier([]ed25519.PublicKey{signer.PublicKey(), oldPub}, clock)
	if err != nil {
		t.Fatal(err)
	}
	d := ticketDescriptor()

	for _, bad := range []int{-1, 1, 2} {
		if _, _, err := signer.SignPlay("a", bad, d); !errors.Is(err, ErrInvalidClaims) {
			t.Fatalf("slot %d: %v", bad, err)
		}
	}
	play, exp, err := signer.SignPlay("a", 0, d)
	if err != nil || exp != 1060 {
		t.Fatal(exp, err)
	}
	got, err := v.Verify(play, "m1")
	if err != nil || got.Kind != KindPlay || got.Slot != 0 || got.AccountID != "a" || got.Descriptor.Seed != 1 {
		t.Fatalf("%+v %v", got, err)
	}
	spec, _, _ := retiring.SignSpectate("b", d)
	if got, err := v.Verify(spec, "m1"); err != nil || got.Kind != KindSpectate {
		t.Fatalf("rotation: %+v %v", got, err)
	}
	if _, err := v.Verify(play, "m2"); !errors.Is(err, ErrMatchMismatch) {
		t.Fatal(err)
	}
	payload, sig, _ := strings.Cut(play, ".")
	other, _, _ := strings.Cut(spec, ".")
	for _, tampered := range []string{other + "." + sig, payload + "x." + sig, payload, ""} {
		if _, err := v.Verify(tampered, "m1"); err == nil {
			t.Fatalf("accepted %q", tampered)
		}
	}
	// A guest token is not a ticket.
	guest, _, _ := NewSigner([]byte("s")).SignGuest("a", "n")
	if _, err := v.Verify(guest, "m1"); err == nil {
		t.Fatal("guest token accepted")
	}
	now = time.Unix(1060, 0)
	if _, err := v.Verify(play, "m1"); !errors.Is(err, ErrExpiredToken) {
		t.Fatal(err)
	}

	parsed, err := ParsePrivateKey(base64.StdEncoding.EncodeToString(priv.Seed()))
	if err != nil || !parsed.Equal(priv) {
		t.Fatal(err)
	}
	keys, err := ParsePublicKeys(base64.StdEncoding.EncodeToString(oldPub) + ", ")
	if err != nil || len(keys) != 1 {
		t.Fatal(keys, err)
	}
	if _, err := ParsePublicKeys("nope"); !errors.Is(err, ErrBadKey) {
		t.Fatal(err)
	}
}
