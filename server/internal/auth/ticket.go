package auth

// Match tickets (ADR-0028): Ed25519-signed, short-lived, slot-bound. Only the
// api holds the private key; relays hold public keys. Guest tokens stay on the
// HMAC Signer in token.go.
//
// Wire format: <base64url(jsonClaims)>.<base64url(ed25519Sig)>, unpadded
// base64url; the signature covers "faultline-ticket-v1." + the first part.

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/orteez/faultline/server/internal/protocol"
)

// Ticket kinds.
const (
	KindPlay     = "play"
	KindSpectate = "spectate"
)

// TicketTTL is the lifetime of a match ticket.
const TicketTTL = 60 * time.Second

const ticketDomain = "faultline-ticket-v1."

// ErrBadKey is returned for a key that is not a base64 Ed25519 key.
var ErrBadKey = errors.New("auth: invalid ed25519 key")

// Ticket is the verified content of a match ticket.
type Ticket struct {
	Kind      string
	AccountID string
	MatchID   string
	// Slot is the slot a play ticket claims; 0 and unused to spectate.
	Slot       int
	Descriptor protocol.MatchDescriptor
	ExpiresAt  int64 // Unix seconds
}

type ticketClaims struct {
	Kind       string          `json:"kind"`
	AccountID  string          `json:"accountId"`
	MatchID    string          `json:"matchId"`
	Slot       int             `json:"slot"`
	Descriptor json.RawMessage `json:"descriptor"`
	ExpiresAt  int64           `json:"exp"`
}

// TicketOption configures a TicketSigner or TicketVerifier.
type TicketOption func(*func() time.Time)

// WithTicketClock overrides the clock used for expiry.
func WithTicketClock(now func() time.Time) TicketOption {
	return func(p *func() time.Time) {
		if now != nil {
			*p = now
		}
	}
}

func ticketClock(opts []TicketOption) func() time.Time {
	now := time.Now
	for _, o := range opts {
		o(&now)
	}
	return now
}

// TicketSigner issues tickets. The api service is its only user.
type TicketSigner struct {
	key ed25519.PrivateKey
	now func() time.Time
}

// NewTicketSigner copies key.
func NewTicketSigner(key ed25519.PrivateKey, opts ...TicketOption) (*TicketSigner, error) {
	if len(key) != ed25519.PrivateKeySize {
		return nil, ErrBadKey
	}
	return &TicketSigner{key: append(ed25519.PrivateKey(nil), key...), now: ticketClock(opts)}, nil
}

// PublicKey returns the key relays need to verify this signer's tickets.
func (s *TicketSigner) PublicKey() ed25519.PublicKey { return s.key.Public().(ed25519.PublicKey) }

// SignPlay issues a ticket that seats accountID in slot of d, until the client
// that holds the slot has spoken (ADR-0037). It returns the token and its expiry
// in Unix seconds.
func (s *TicketSigner) SignPlay(accountID string, slot int, d protocol.MatchDescriptor) (string, int64, error) {
	if !humanSlot(d, slot) {
		return "", 0, fmt.Errorf("%w: slot %d is not a human slot", ErrInvalidClaims, slot)
	}
	return s.sign(KindPlay, accountID, slot, d)
}

// SignSpectate issues a read-only ticket for d.
func (s *TicketSigner) SignSpectate(accountID string, d protocol.MatchDescriptor) (string, int64, error) {
	return s.sign(KindSpectate, accountID, 0, d)
}

func (s *TicketSigner) sign(kind, accountID string, slot int, d protocol.MatchDescriptor) (string, int64, error) {
	if accountID == "" {
		return "", 0, ErrInvalidClaims
	}
	desc, err := d.Encode() // validates
	if err != nil {
		return "", 0, err
	}
	exp := s.now().Add(TicketTTL).Unix()
	raw, err := json.Marshal(ticketClaims{
		Kind: kind, AccountID: accountID, MatchID: d.MatchID, Slot: slot, Descriptor: desc, ExpiresAt: exp,
	})
	if err != nil {
		return "", 0, err
	}
	payload := base64.RawURLEncoding.EncodeToString(raw)
	sig := ed25519.Sign(s.key, []byte(ticketDomain+payload))
	return payload + "." + base64.RawURLEncoding.EncodeToString(sig), exp, nil
}

// TicketVerifier checks tickets against one or more public keys (two during a
// key rotation).
type TicketVerifier struct {
	keys []ed25519.PublicKey
	now  func() time.Time
}

// NewTicketVerifier requires at least one key.
func NewTicketVerifier(keys []ed25519.PublicKey, opts ...TicketOption) (*TicketVerifier, error) {
	if len(keys) == 0 {
		return nil, ErrBadKey
	}
	v := &TicketVerifier{now: ticketClock(opts)}
	for _, k := range keys {
		if len(k) != ed25519.PublicKeySize {
			return nil, ErrBadKey
		}
		v.keys = append(v.keys, append(ed25519.PublicKey(nil), k...))
	}
	return v, nil
}

// Verify checks signature, expiry, claims and that the ticket is for matchID.
func (v *TicketVerifier) Verify(token, matchID string) (Ticket, error) {
	payload, sigB64, ok := strings.Cut(token, ".")
	if !ok || payload == "" || sigB64 == "" {
		return Ticket{}, ErrMalformedToken
	}
	sig, err := base64.RawURLEncoding.Strict().DecodeString(sigB64)
	if err != nil {
		return Ticket{}, ErrMalformedToken
	}
	msg := []byte(ticketDomain + payload)
	signed := false
	for _, k := range v.keys {
		if ed25519.Verify(k, msg, sig) {
			signed = true
			break
		}
	}
	if !signed {
		return Ticket{}, ErrInvalidSignature
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(payload)
	if err != nil {
		return Ticket{}, ErrMalformedToken
	}
	var c ticketClaims
	if err := json.Unmarshal(raw, &c); err != nil {
		return Ticket{}, ErrMalformedToken
	}
	if c.Kind != KindPlay && c.Kind != KindSpectate {
		return Ticket{}, ErrWrongKind
	}
	if c.ExpiresAt <= v.now().Unix() {
		return Ticket{}, ErrExpiredToken
	}
	d, err := protocol.ParseDescriptor(c.Descriptor)
	if err != nil {
		return Ticket{}, fmt.Errorf("%w: %v", ErrInvalidClaims, err)
	}
	if c.AccountID == "" || c.MatchID != d.MatchID || (c.Kind == KindPlay && !humanSlot(d, c.Slot)) {
		return Ticket{}, ErrInvalidClaims
	}
	if c.MatchID != matchID {
		return Ticket{}, ErrMatchMismatch
	}
	return Ticket{
		Kind: c.Kind, AccountID: c.AccountID, MatchID: c.MatchID, Slot: c.Slot, Descriptor: d, ExpiresAt: c.ExpiresAt,
	}, nil
}

func humanSlot(d protocol.MatchDescriptor, slot int) bool {
	return slot >= 0 && slot < len(d.Slots) && d.Slots[slot].Controller == protocol.ControllerHuman
}

// ParsePrivateKey reads a standard-base64 32-byte Ed25519 seed (or the 64-byte
// expanded key).
func ParsePrivateKey(s string) (ed25519.PrivateKey, error) {
	b, err := base64.StdEncoding.DecodeString(strings.TrimSpace(s))
	switch {
	case err != nil:
		return nil, ErrBadKey
	case len(b) == ed25519.SeedSize:
		return ed25519.NewKeyFromSeed(b), nil
	case len(b) == ed25519.PrivateKeySize:
		return ed25519.PrivateKey(b), nil
	}
	return nil, ErrBadKey
}

// ParsePublicKeys reads a comma-separated list of standard-base64 32-byte keys.
func ParsePublicKeys(s string) ([]ed25519.PublicKey, error) {
	var out []ed25519.PublicKey
	for _, f := range strings.Split(s, ",") {
		if f = strings.TrimSpace(f); f == "" {
			continue
		}
		b, err := base64.StdEncoding.DecodeString(f)
		if err != nil || len(b) != ed25519.PublicKeySize {
			return nil, ErrBadKey
		}
		out = append(out, b)
	}
	if len(out) == 0 {
		return nil, ErrBadKey
	}
	return out, nil
}
