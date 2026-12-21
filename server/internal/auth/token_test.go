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

func TestTokenExpiry(t *testing.T) {
	cur := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	s := NewSigner([]byte("secret"), WithClock(func() time.Time { return cur }))

	guestTok, _, err := s.SignGuest("g_1", "Guest")
	if err != nil {
		t.Fatalf("SignGuest: %v", err)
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

	tok, _, err := s.SignGuest("g_1", "Guest")
	if err != nil {
		t.Fatalf("SignGuest: %v", err)
	}

	other := NewSigner([]byte("different-secret"), WithClock(func() time.Time { return now }))
	if _, err := other.VerifyGuest(tok); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature for wrong secret, got %v", err)
	}

	// Tamper with payload to change account while reusing original signature.
	parts := strings.Split(tok, ".")
	raw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		t.Fatalf("decode payload: %v", err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	m["accountId"] = "g_2"
	tamperedRaw, err := json.Marshal(m)
	if err != nil {
		t.Fatalf("marshal tampered: %v", err)
	}
	tampered := base64.RawURLEncoding.EncodeToString(tamperedRaw) + "." + parts[1]
	if _, err := s.VerifyGuest(tampered); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature for tampered payload, got %v", err)
	}

	// Flip a byte in the signature.
	badSig := []byte(parts[1])
	if badSig[0] == 'A' {
		badSig[0] = 'B'
	} else {
		badSig[0] = 'A'
	}
	if _, err := s.VerifyGuest(parts[0] + "." + string(badSig)); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature for tampered sig, got %v", err)
	}

	// Original untouched token still verifies (defensive copy worked).
	if _, err := s.VerifyGuest(tok); err != nil {
		t.Fatalf("original token failed after secret mutation: %v", err)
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
}
