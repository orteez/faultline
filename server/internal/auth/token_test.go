package auth

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestGuestTokenRoundTrip(t *testing.T) {
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	s := NewSigner([]byte("super-secret-key"), WithClock(func() time.Time { return now }))

	tok, exp, err := s.SignGuest("g_1234", "SeismicAce")
	if err != nil {
		t.Fatalf("SignGuest: %v", err)
	}
	if want := now.Add(GuestTTL).Unix(); exp != want {
		t.Fatalf("expiresAt = %d, want %d", exp, want)
	}
	if parts := strings.Split(tok, "."); len(parts) != 2 {
		t.Fatalf("expected 2 dot-separated segments, got %d", len(parts))
	}

	claims, err := s.VerifyGuest(tok)
	if err != nil {
		t.Fatalf("VerifyGuest: %v", err)
	}
	if claims.Kind != KindGuest {
		t.Fatalf("Kind = %q, want %q", claims.Kind, KindGuest)
	}
	if claims.AccountID != "g_1234" || claims.DisplayName != "SeismicAce" {
		t.Fatalf("unexpected identity claims: %+v", claims)
	}
	if claims.IssuedAt != now.Unix() || claims.ExpiresAt != exp {
		t.Fatalf("unexpected timestamps: %+v", claims)
	}
}

func TestMatchTicketRoundTrip(t *testing.T) {
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	s := NewSigner([]byte("super-secret-key"), WithClock(func() time.Time { return now }))

	tok, exp, err := s.SignMatchTicket("g_1234", "m_abcd", "ws://localhost:8080/ws", OpenSlot)
	if err != nil {
		t.Fatalf("SignMatchTicket: %v", err)
	}
	if want := now.Add(MatchTicketTTL).Unix(); exp != want {
		t.Fatalf("expiresAt = %d, want %d", exp, want)
	}

	claims, err := s.VerifyMatchTicket(tok, "m_abcd")
	if err != nil {
		t.Fatalf("VerifyMatchTicket: %v", err)
	}
	if claims.Kind != KindMatch || claims.AccountID != "g_1234" || claims.MatchID != "m_abcd" {
		t.Fatalf("unexpected claims: %+v", claims)
	}
	if claims.RelayURL != "ws://localhost:8080/ws" || claims.Slot != OpenSlot {
		t.Fatalf("unexpected relay/slot: %+v", claims)
	}

	// Empty expectedMatchID accepts any matchId.
	if _, err := s.VerifyMatchTicket(tok, ""); err != nil {
		t.Fatalf("VerifyMatchTicket with empty expectedMatchID: %v", err)
	}

	// Default SignMatchTicket leaves MaxPlayers zero and omits it from JSON.
	if claims.MaxPlayers != 0 {
		t.Fatalf("MaxPlayers = %d, want 0", claims.MaxPlayers)
	}
	rawPayload, err := base64.RawURLEncoding.Strict().DecodeString(strings.Split(tok, ".")[0])
	if err != nil {
		t.Fatalf("decode payload: %v", err)
	}
	if strings.Contains(string(rawPayload), "maxPlayers") {
		t.Fatalf("expected maxPlayers omitted when zero, got %s", rawPayload)
	}

	// Mismatched matchId must fail.
	if _, err := s.VerifyMatchTicket(tok, "m_other"); !errors.Is(err, ErrMatchMismatch) {
		t.Fatalf("expected ErrMatchMismatch, got %v", err)
	}
}

func TestMatchTicketWithPlayersRoundTrip(t *testing.T) {
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	s := NewSigner([]byte("super-secret-key"), WithClock(func() time.Time { return now }))

	for _, mp := range []int{2, 4, 6} {
		tok, _, err := s.SignMatchTicketWithPlayers("g_1234", "m_team", "ws://localhost:8080/ws", OpenSlot, mp)
		if err != nil {
			t.Fatalf("SignMatchTicketWithPlayers(%d): %v", mp, err)
		}
		claims, err := s.VerifyMatchTicket(tok, "m_team")
		if err != nil {
			t.Fatalf("VerifyMatchTicket(%d): %v", mp, err)
		}
		if claims.MaxPlayers != mp {
			t.Fatalf("MaxPlayers = %d, want %d", claims.MaxPlayers, mp)
		}
	}

	if _, _, err := s.SignMatchTicketWithPlayers("g_1234", "m_team", "ws://relay/ws", OpenSlot, -1); !errors.Is(err, ErrInvalidClaims) {
		t.Fatalf("expected ErrInvalidClaims for negative maxPlayers, got %v", err)
	}
}

func TestTokenExpiry(t *testing.T) {
	cur := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	s := NewSigner([]byte("secret"), WithClock(func() time.Time { return cur }))

	guestTok, _, err := s.SignGuest("g_1", "Guest")
	if err != nil {
		t.Fatalf("SignGuest: %v", err)
	}
	ticketTok, _, err := s.SignMatchTicket("g_1", "m_1", "ws://relay/ws", 0)
	if err != nil {
		t.Fatalf("SignMatchTicket: %v", err)
	}

	// 1 second before ticket expiry succeeds.
	cur = cur.Add(MatchTicketTTL - time.Second)
	if _, err := s.VerifyMatchTicket(ticketTok, "m_1"); err != nil {
		t.Fatalf("ticket should still be valid: %v", err)
	}

	// At exact ticket expiry it is rejected, while guest token remains valid.
	cur = cur.Add(time.Second)
	if _, err := s.VerifyMatchTicket(ticketTok, "m_1"); !errors.Is(err, ErrExpiredToken) {
		t.Fatalf("expected ErrExpiredToken for ticket, got %v", err)
	}
	if _, err := s.VerifyGuest(guestTok); err != nil {
		t.Fatalf("guest token should still be valid: %v", err)
	}

	// At guest token expiry it is rejected.
	cur = time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC).Add(GuestTTL)
	if _, err := s.VerifyGuest(guestTok); !errors.Is(err, ErrExpiredToken) {
		t.Fatalf("expected ErrExpiredToken for guest, got %v", err)
	}
}

func TestTokenTamperAndWrongSecret(t *testing.T) {
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	secret := []byte("original-secret")
	s := NewSigner(secret, WithClock(func() time.Time { return now }))

	// Mutating caller's slice must not affect signer.
	secret[0] = 'X'

	tok, _, err := s.SignMatchTicket("g_1", "m_1", "ws://relay/ws", 0)
	if err != nil {
		t.Fatalf("SignMatchTicket: %v", err)
	}

	other := NewSigner([]byte("different-secret"), WithClock(func() time.Time { return now }))
	if _, err := other.VerifyMatchTicket(tok, "m_1"); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature for wrong secret, got %v", err)
	}

	// Tamper with payload to escalate slot while reusing original signature.
	parts := strings.Split(tok, ".")
	raw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		t.Fatalf("decode payload: %v", err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	m["slot"] = 1
	tamperedRaw, err := json.Marshal(m)
	if err != nil {
		t.Fatalf("marshal tampered: %v", err)
	}
	tampered := base64.RawURLEncoding.EncodeToString(tamperedRaw) + "." + parts[1]
	if _, err := s.VerifyMatchTicket(tampered, "m_1"); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature for tampered payload, got %v", err)
	}

	// Flip a byte in the signature.
	badSig := []byte(parts[1])
	if badSig[0] == 'A' {
		badSig[0] = 'B'
	} else {
		badSig[0] = 'A'
	}
	if _, err := s.VerifyMatchTicket(parts[0]+"."+string(badSig), "m_1"); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature for tampered sig, got %v", err)
	}

	// Original untouched token still verifies (defensive copy worked).
	if _, err := s.VerifyMatchTicket(tok, "m_1"); err != nil {
		t.Fatalf("original token failed after secret mutation: %v", err)
	}
}

func TestTokenWrongKind(t *testing.T) {
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	s := NewSigner([]byte("secret"), WithClock(func() time.Time { return now }))

	guestTok, _, err := s.SignGuest("g_1", "Guest")
	if err != nil {
		t.Fatalf("SignGuest: %v", err)
	}
	ticketTok, _, err := s.SignMatchTicket("g_1", "m_1", "ws://relay/ws", OpenSlot)
	if err != nil {
		t.Fatalf("SignMatchTicket: %v", err)
	}

	if _, err := s.VerifyMatchTicket(guestTok, ""); !errors.Is(err, ErrWrongKind) {
		t.Fatalf("expected ErrWrongKind verifying guest as ticket, got %v", err)
	}
	if _, err := s.VerifyGuest(ticketTok); !errors.Is(err, ErrWrongKind) {
		t.Fatalf("expected ErrWrongKind verifying ticket as guest, got %v", err)
	}
}

func TestTokenMalformedAndEmptySecret(t *testing.T) {
	s := NewSigner([]byte("secret"))
	for _, tok := range []string{"", "nodot", ".sig", "payload.", "a.b.c", "!!!.???"} {
		if _, err := s.VerifyGuest(tok); !errors.Is(err, ErrMalformedToken) {
			t.Fatalf("VerifyGuest(%q): expected ErrMalformedToken, got %v", tok, err)
		}
	}

	empty := NewSigner(nil)
	if _, _, err := empty.SignGuest("g_1", "Guest"); !errors.Is(err, ErrEmptySecret) {
		t.Fatalf("expected ErrEmptySecret on SignGuest, got %v", err)
	}
	if _, err := empty.VerifyGuest("a.b"); !errors.Is(err, ErrEmptySecret) {
		t.Fatalf("expected ErrEmptySecret on VerifyGuest, got %v", err)
	}
	if _, _, err := s.SignGuest("", "Guest"); !errors.Is(err, ErrInvalidClaims) {
		t.Fatalf("expected ErrInvalidClaims for empty accountID, got %v", err)
	}
	if _, _, err := s.SignMatchTicket("g_1", "", "ws://relay", OpenSlot); !errors.Is(err, ErrInvalidClaims) {
		t.Fatalf("expected ErrInvalidClaims for empty matchID, got %v", err)
	}
}
