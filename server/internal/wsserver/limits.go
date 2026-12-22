package wsserver

// Per-connection inbound rate limits. Every message type has its own token
// bucket, sized well above what an honest client sends; excess messages are
// dropped and the socket stays open.

import "time"

type msgClass int

const (
	classSubmit msgClass = iota
	classHash
	classPing
	classPong
	classText // any small text frame, charged before it is parsed
	classQuickPing
	classSnapshot
	classCaughtUp
	classSnapshotRejected
	classResult
	classBad     // undecodable or unknown
	classWarning // not a message: bounds warnings a client can provoke
	classCount
)

// largeTextBytes: only a snapshotUpload is bigger than this, so larger frames
// are charged as one before any parsing.
const largeTextBytes = 64 << 10

var classLimits = [classCount]struct{ perSecond, burst float64 }{
	classSubmit: {60, 120},
	// A resumed client replaying a long match reports many checkpoints at once.
	classHash:             {20, 200},
	classPing:             {5, 20},
	classPong:             {10, 20},
	classText:             {20, 60},
	classQuickPing:        {1, 5},
	classSnapshot:         {1, 4},
	classCaughtUp:         {5, 20},
	classSnapshotRejected: {1, 8},
	classResult:           {1, 5},
	classBad:              {1, 5},
	classWarning:          {0.2, 3},
}

// limiter is used by one reader goroutine only.
type limiter struct {
	tokens [classCount]float64
	last   [classCount]time.Time
}

func (l *limiter) allow(c msgClass) bool {
	now, limit := time.Now(), classLimits[c]
	if l.last[c].IsZero() {
		l.tokens[c] = limit.burst
	} else {
		l.tokens[c] = min(limit.burst, l.tokens[c]+now.Sub(l.last[c]).Seconds()*limit.perSecond)
	}
	l.last[c] = now
	if l.tokens[c] < 1 {
		return false
	}
	l.tokens[c]--
	return true
}
