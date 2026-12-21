package api

import (
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"
)

// RateLimit is a token bucket: Burst requests at once, refilled at PerSecond.
type RateLimit struct {
	PerSecond float64
	Burst     float64
}

var (
	// DefaultPostLimit leaves room for several players behind one address.
	DefaultPostLimit = RateLimit{PerSecond: 2, Burst: 20}
	// DefaultGuestLimit is the tighter limit on guest creation.
	DefaultGuestLimit = RateLimit{PerSecond: 0.2, Burst: 10}
)

func (l RateLimit) orDefault(def RateLimit) RateLimit {
	if l.PerSecond <= 0 || l.Burst < 1 {
		return def
	}
	return l
}

// maxBuckets bounds the limiter's memory. Addresses beyond it share one bucket.
const maxBuckets = 20_000

type bucket struct {
	tokens float64
	last   time.Time
}

// limiter holds one token bucket per client address. Addresses are kept only in
// memory and are never logged (ADR-0018).
type limiter struct {
	limit RateLimit

	mu       sync.Mutex
	buckets  map[netip.Addr]bucket
	overflow bucket
	peak     int
}

func newLimiter(limit RateLimit) *limiter {
	return &limiter{limit: limit, buckets: make(map[netip.Addr]bucket)}
}

func (l *limiter) refill(b bucket, now time.Time) bucket {
	if b.last.IsZero() {
		return bucket{tokens: l.limit.Burst, last: now}
	}
	if elapsed := now.Sub(b.last); elapsed > 0 {
		b.tokens = min(l.limit.Burst, b.tokens+elapsed.Seconds()*l.limit.PerSecond)
		b.last = now
	}
	return b
}

// allow takes one token, or reports how long until one is available.
func (l *limiter) allow(addr netip.Addr, now time.Time) (time.Duration, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	b, known := l.buckets[addr]
	shared := !known && len(l.buckets) >= maxBuckets
	if shared {
		b = l.overflow
	}
	b = l.refill(b, now)
	ok := b.tokens >= 1
	var wait time.Duration
	if ok {
		b.tokens--
	} else {
		wait = time.Duration((1 - b.tokens) / l.limit.PerSecond * float64(time.Second))
	}
	if shared {
		l.overflow = b
	} else {
		l.buckets[addr] = b
	}
	return wait, ok
}

// prune forgets addresses whose bucket has refilled.
func (l *limiter) prune(now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.peak = max(l.peak, len(l.buckets))
	for addr, b := range l.buckets {
		if l.refill(b, now).tokens >= l.limit.Burst {
			delete(l.buckets, addr)
		}
	}
	l.buckets = shrink(l.buckets, &l.peak)
}

// clientAddr is the address a request is rate limited under. X-Forwarded-For
// counts only when the peer is a trusted proxy, and then the right-most entry
// that is not itself a trusted proxy wins. IPv6 clients are grouped by /64.
func clientAddr(r *http.Request, trusted []netip.Prefix) netip.Addr {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return netip.Addr{} // unparseable peers share one bucket
	}
	addr = addr.Unmap().WithZone("")
	isTrusted := func(a netip.Addr) bool {
		return slices.ContainsFunc(trusted, func(p netip.Prefix) bool { return p.Contains(a) })
	}
	if isTrusted(addr) {
		hops := strings.Split(strings.Join(r.Header.Values("X-Forwarded-For"), ","), ",")
		for i := len(hops) - 1; i >= 0; i-- {
			hop, err := netip.ParseAddr(strings.TrimSpace(hops[i]))
			if err != nil {
				break
			}
			addr = hop.Unmap().WithZone("")
			if !isTrusted(addr) {
				break
			}
		}
	}
	if addr.Is6() {
		if prefix, err := addr.Prefix(64); err == nil {
			return prefix.Addr()
		}
	}
	return addr
}
