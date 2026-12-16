package relay

import "time"

// tokenBucket is a simple per-player command rate limiter driven by an
// injected clock (no goroutines, no timers).
type tokenBucket struct {
	capacity float64
	perSec   float64
	tokens   float64
	last     time.Time
}

func newTokenBucket(perSec float64, burst int, now time.Time) *tokenBucket {
	return &tokenBucket{capacity: float64(burst), perSec: perSec, tokens: float64(burst), last: now}
}

// take tries to consume n tokens; it is all-or-nothing.
func (b *tokenBucket) take(n int, now time.Time) bool {
	if dt := now.Sub(b.last).Seconds(); dt > 0 {
		b.tokens += dt * b.perSec
		if b.tokens > b.capacity {
			b.tokens = b.capacity
		}
		b.last = now
	}
	if float64(n) > b.tokens {
		return false
	}
	b.tokens -= float64(n)
	return true
}
