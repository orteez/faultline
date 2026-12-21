// Package auth holds Faultline's credentials (ADR-0028): HMAC-SHA256 guest
// tokens known only to the HTTP API (this file) and Ed25519 match tickets the
// relay verifies (ticket.go).
//
// Token wire format: <base64url(jsonPayload)>.<base64url(hmacSHA256(payloadB64))>
// using unpadded RFC 4648 URL-safe base64 (base64.RawURLEncoding).
package auth

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

const (
	// KindGuest identifies a 30-day guest session token.
	KindGuest = "guest"
	// KindMatch identifies a short-lived relay match ticket.
	KindMatch = "match"

	// GuestTTL is the lifetime of a signed guest account token.
	GuestTTL = 30 * 24 * time.Hour
	// MatchTicketTTL is the lifetime of a signed relay match ticket.
	MatchTicketTTL = 60 * time.Second

	// OpenSlot indicates the relay should assign the next open player slot.
	OpenSlot = -1
)

var (
	// ErrEmptySecret is returned when signing or verifying without an HMAC secret.
	ErrEmptySecret = errors.New("auth: empty signing secret")
	// ErrMalformedToken is returned when a token does not match <payload>.<sig>.
	ErrMalformedToken = errors.New("auth: malformed token")
	// ErrInvalidSignature is returned when HMAC verification fails.
	ErrInvalidSignature = errors.New("auth: invalid signature")
	// ErrExpiredToken is returned when the token's expiry timestamp has passed.
	ErrExpiredToken = errors.New("auth: token expired")
	// ErrWrongKind is returned when a token's kind does not match the verifier.
	ErrWrongKind = errors.New("auth: wrong token kind")
	// ErrMatchMismatch is returned when a ticket's matchId differs from expected.
	ErrMatchMismatch = errors.New("auth: match id mismatch")
	// ErrInvalidClaims is returned when required claims are missing.
	ErrInvalidClaims = errors.New("auth: invalid claims")
)

// GuestClaims is the payload carried by a signed guest session token.
type GuestClaims struct {
	Kind        string `json:"kind"`
	AccountID   string `json:"accountId"`
	DisplayName string `json:"displayName"`
	IssuedAt    int64  `json:"issuedAt"`
	ExpiresAt   int64  `json:"expiresAt"`
}

// MatchTicketClaims is the payload carried by a signed relay match ticket.
type MatchTicketClaims struct {
	Kind       string `json:"kind"`
	AccountID  string `json:"accountId"`
	MatchID    string `json:"matchId"`
	RelayURL   string `json:"relayUrl"`
	Slot       int    `json:"slot"`
	MaxPlayers int    `json:"maxPlayers,omitempty"`
	IssuedAt   int64  `json:"issuedAt"`
	ExpiresAt  int64  `json:"expiresAt"`
}

// Option configures a Signer.
type Option func(*Signer)

// WithClock overrides the clock used for IssuedAt/ExpiresAt checks.
func WithClock(now func() time.Time) Option {
	return func(s *Signer) {
		if now != nil {
			s.now = now
		}
	}
}

// Signer signs and verifies guest tokens and match tickets using HMAC-SHA256.
type Signer struct {
	secret []byte
	now    func() time.Time
}

// NewSigner constructs a Signer with a defensive copy of secret.
func NewSigner(secret []byte, opts ...Option) *Signer {
	s := &Signer{
		secret: append([]byte(nil), secret...),
		now:    time.Now,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(s)
		}
	}
	return s
}

// SignGuest issues a signed guest token valid for GuestTTL.
func (s *Signer) SignGuest(accountID, displayName string) (string, int64, error) {
	if accountID == "" {
		return "", 0, ErrInvalidClaims
	}
	now := s.now()
	expiresAt := now.Add(GuestTTL).Unix()
	claims := GuestClaims{
		Kind:        KindGuest,
		AccountID:   accountID,
		DisplayName: displayName,
		IssuedAt:    now.Unix(),
		ExpiresAt:   expiresAt,
	}
	tok, err := s.sign(claims)
	if err != nil {
		return "", 0, err
	}
	return tok, expiresAt, nil
}

// VerifyGuest validates a guest token's signature, kind, required fields, and expiry.
func (s *Signer) VerifyGuest(token string) (GuestClaims, error) {
	var claims GuestClaims
	payload, err := s.verifyAndDecode(token)
	if err != nil {
		return claims, err
	}
	if err := json.Unmarshal(payload, &claims); err != nil {
		return GuestClaims{}, ErrMalformedToken
	}
	if claims.Kind != KindGuest {
		return GuestClaims{}, ErrWrongKind
	}
	if claims.AccountID == "" {
		return GuestClaims{}, ErrInvalidClaims
	}
	if claims.ExpiresAt <= s.now().Unix() {
		return GuestClaims{}, ErrExpiredToken
	}
	return claims, nil
}

// SignMatchTicket issues a signed match ticket valid for MatchTicketTTL.
//
// Deprecated: the relay no longer accepts HMAC tickets. Use TicketSigner; this
// remains only until the api moves to it.
// Pass OpenSlot (-1) to let the relay assign an open slot.
func (s *Signer) SignMatchTicket(accountID, matchID, relayURL string, slot int) (string, int64, error) {
	return s.SignMatchTicketWithPlayers(accountID, matchID, relayURL, slot, 0)
}

// Deprecated: use TicketSigner.
//
// SignMatchTicketWithPlayers issues a signed match ticket valid for
// MatchTicketTTL carrying an optional maxPlayers hint (0 = unspecified).
// Pass OpenSlot (-1) to let the relay assign an open slot.
func (s *Signer) SignMatchTicketWithPlayers(accountID, matchID, relayURL string, slot, maxPlayers int) (string, int64, error) {
	if accountID == "" || matchID == "" || maxPlayers < 0 {
		return "", 0, ErrInvalidClaims
	}
	now := s.now()
	expiresAt := now.Add(MatchTicketTTL).Unix()
	claims := MatchTicketClaims{
		Kind:       KindMatch,
		AccountID:  accountID,
		MatchID:    matchID,
		RelayURL:   relayURL,
		Slot:       slot,
		MaxPlayers: maxPlayers,
		IssuedAt:   now.Unix(),
		ExpiresAt:  expiresAt,
	}
	tok, err := s.sign(claims)
	if err != nil {
		return "", 0, err
	}
	return tok, expiresAt, nil
}

// VerifyMatchTicket validates a match ticket's signature, kind, required fields,
// expiry, and (when expectedMatchID is non-empty) exact matchId equality.
func (s *Signer) VerifyMatchTicket(token string, expectedMatchID string) (MatchTicketClaims, error) {
	var claims MatchTicketClaims
	payload, err := s.verifyAndDecode(token)
	if err != nil {
		return claims, err
	}
	if err := json.Unmarshal(payload, &claims); err != nil {
		return MatchTicketClaims{}, ErrMalformedToken
	}
	if claims.Kind != KindMatch {
		return MatchTicketClaims{}, ErrWrongKind
	}
	if claims.AccountID == "" || claims.MatchID == "" {
		return MatchTicketClaims{}, ErrInvalidClaims
	}
	if claims.ExpiresAt <= s.now().Unix() {
		return MatchTicketClaims{}, ErrExpiredToken
	}
	if expectedMatchID != "" && claims.MatchID != expectedMatchID {
		return MatchTicketClaims{}, ErrMatchMismatch
	}
	return claims, nil
}

func (s *Signer) sign(claims any) (string, error) {
	if len(s.secret) == 0 {
		return "", ErrEmptySecret
	}
	raw, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	payloadB64 := base64.RawURLEncoding.EncodeToString(raw)
	sig := s.computeMAC(payloadB64)
	sigB64 := base64.RawURLEncoding.EncodeToString(sig)
	return payloadB64 + "." + sigB64, nil
}

func (s *Signer) verifyAndDecode(token string) ([]byte, error) {
	if len(s.secret) == 0 {
		return nil, ErrEmptySecret
	}
	payloadB64, sigB64, ok := strings.Cut(token, ".")
	if !ok || payloadB64 == "" || sigB64 == "" || strings.Contains(sigB64, ".") {
		return nil, ErrMalformedToken
	}
	sig, err := base64.RawURLEncoding.Strict().DecodeString(sigB64)
	if err != nil {
		return nil, ErrMalformedToken
	}
	expected := s.computeMAC(payloadB64)
	if !hmac.Equal(sig, expected) {
		return nil, ErrInvalidSignature
	}
	payload, err := base64.RawURLEncoding.Strict().DecodeString(payloadB64)
	if err != nil {
		return nil, ErrMalformedToken
	}
	return payload, nil
}

func (s *Signer) computeMAC(payloadB64 string) []byte {
	mac := hmac.New(sha256.New, s.secret)
	_, _ = mac.Write([]byte(payloadB64))
	return mac.Sum(nil)
}
