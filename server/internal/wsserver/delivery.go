package wsserver

// Delivery to one connection (ADR-0034 §7).
//
// Turns are never queued. The room's log holds them, and each connection's
// writer reads them by position, up to the limit released to it. Only the other
// frames are queued, and each is stamped with the limit of the moment it was
// queued: the writer sends the turns below that position first. The stream is
// therefore the one a single queue of turns and frames would give, but a slow
// connection only falls behind.
//
// Per connection this holds at most Options.SendQueue control items and
// maxControlBytes of their frames, one batch of turnBatch turns, one encoded
// turn and a kernel send buffer of Options.SendBuffer bytes.

import (
	"bufio"
	"context"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/relay"
)

const (
	// maxControlBytes holds every catch-up a connection can ask for in a row,
	// each with a snapshot of the largest size.
	maxControlBytes = 16 << 20
	// A batch of turns shares one write deadline, so it is bounded in turns and
	// bytes.
	turnBatch      = 128
	turnBatchBytes = 32 << 10
)

type outFrame struct {
	typ  websocket.MessageType
	data []byte
}

// outItem is one queue entry: frames written in order, then either nothing, a
// move to another turn position, or a close.
type outItem struct {
	frames []outFrame
	// replay: after the frames the turns from .. upTo-1 follow (a catch-up).
	replay     bool
	from, upTo uint32
	close      websocket.StatusCode // 0 keeps the socket open
	reason     string
	at         uint32 // turns below at are written before the frames
}

func (it outItem) size() (n int) {
	for _, f := range it.frames {
		n += len(f.data)
	}
	return n
}

type conn struct {
	id        relay.PlayerID
	spectator bool
	ws        *websocket.Conn
	cancel    context.CancelFunc
	once      sync.Once
	confirmed bool    // reader goroutine only
	limits    limiter // reader goroutine only
	sentSnap  uint32  // spectators; guarded by match.dispatchMu

	writeTimeout time.Duration
	minWriteRate int // bytes per second
	maxQueue     int
	wake         chan struct{} // the queue or the limit changed

	mu     sync.Mutex
	queue  []outItem
	queued int    // bytes in queue
	limit  uint32 // turns below limit are released to this connection
}

func (s *Server) newConn(ws *websocket.Conn, cancel context.CancelFunc, id relay.PlayerID) *conn {
	return &conn{
		id: id, ws: ws, cancel: cancel, wake: make(chan struct{}, 1),
		writeTimeout: s.opts.WriteTimeout, minWriteRate: s.opts.MinWriteRate, maxQueue: s.opts.SendQueue,
	}
}

func (c *conn) signal() {
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

// enqueue never blocks. Turns do not count, so a full queue means a client
// that stopped reading, which is dropped.
func (c *conn) enqueue(it outItem) {
	n := it.size()
	c.mu.Lock()
	if len(c.queue) >= c.maxQueue || c.queued+n > maxControlBytes {
		c.mu.Unlock()
		c.close(websocket.StatusPolicyViolation, "send queue overflow")
		return
	}
	it.at = c.limit
	if it.replay {
		c.limit = max(c.limit, it.upTo)
	}
	c.queue = append(c.queue, it)
	c.queued += n
	c.mu.Unlock()
	c.signal()
}

// release lets the writer send the turns below upTo.
func (c *conn) release(upTo uint32) {
	c.mu.Lock()
	c.limit = max(c.limit, upTo)
	c.mu.Unlock()
	c.signal()
}

func (c *conn) send(f ...outFrame) { c.enqueue(outItem{frames: f}) }

// sendDroppable queues a frame nothing depends on (a ping) only while the
// queue is less than half full, so pings can never get a client disconnected.
func (c *conn) sendDroppable(f outFrame) {
	c.mu.Lock()
	room := len(c.queue) < c.maxQueue/2
	c.mu.Unlock()
	if room {
		c.send(f)
	}
}

// finish writes f, then closes the socket.
func (c *conn) finish(code websocket.StatusCode, reason string, f ...outFrame) {
	c.enqueue(outItem{frames: f, close: code, reason: reason})
}

func (c *conn) close(code websocket.StatusCode, reason string) {
	c.once.Do(func() {
		go func() {
			_ = c.ws.Close(code, reason)
			c.cancel()
		}()
	})
}

// writeContext bounds one write of n bytes: a peer that takes less than
// minWriteRate for writeTimeout longer than the bytes need is stuck.
func (c *conn) writeContext(ctx context.Context, n int) (context.Context, context.CancelFunc) {
	d := c.writeTimeout + time.Duration(n)*time.Second/time.Duration(c.minWriteRate)
	return context.WithTimeout(ctx, d)
}

// writer is the only sender of data frames. turns is the room's log.
func (c *conn) writer(ctx context.Context, turns func(dst []protocol.Turn, from, to uint32) []protocol.Turn) {
	var (
		next  uint32 // the next turn to write
		batch = make([]protocol.Turn, 0, turnBatch)
	)
	for {
		c.mu.Lock()
		if len(c.queue) > 0 && next >= c.queue[0].at {
			it := c.queue[0]
			c.queue[0] = outItem{}
			c.queue = c.queue[1:]
			c.queued -= it.size()
			c.mu.Unlock()
			for _, f := range it.frames {
				wctx, cancel := c.writeContext(ctx, len(f.data))
				err := c.ws.Write(wctx, f.typ, f.data)
				cancel()
				if err != nil {
					c.close(websocket.StatusInternalError, "write failed")
					return
				}
			}
			if it.replay {
				next = it.from
			}
			if it.close != 0 {
				c.close(it.close, it.reason)
				return
			}
			continue
		}
		until := c.limit
		if len(c.queue) > 0 {
			until = c.queue[0].at
		}
		c.mu.Unlock()

		batch = batch[:0]
		if next < until {
			batch = turns(batch, next, until)
		}
		if len(batch) == 0 {
			select {
			case <-ctx.Done():
				return
			case <-c.wake:
				continue
			}
		}
		n, size := 0, 0
		for n < len(batch) && size < turnBatchBytes {
			size += 7
			for _, cmd := range batch[n].Commands {
				size += cmd.Size()
			}
			n++
		}
		wctx, cancel := c.writeContext(ctx, size)
		for _, t := range batch[:n] {
			b, err := t.Encode()
			if err == nil {
				err = c.ws.Write(wctx, websocket.MessageBinary, b)
			}
			if err != nil {
				cancel()
				c.close(websocket.StatusInternalError, "write failed")
				return
			}
		}
		cancel()
		next += uint32(n)
	}
}

// boundSendBuffer shrinks the kernel send buffer of the connection a WebSocket
// is accepted on. A blocked write resumes only once about a third of that
// buffer is free, which with the several megabytes Linux grows it to takes a
// slow link longer than any sensible write timeout. It also keeps what a
// connection can hold in the kernel small.
type boundSendBuffer struct {
	http.ResponseWriter
	bytes int
}

func (w boundSendBuffer) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	nc, rw, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err != nil {
		return nil, nil, err
	}
	tcp := nc
	if t, ok := nc.(interface{ NetConn() net.Conn }); ok { // TLS
		tcp = t.NetConn()
	}
	if b, ok := tcp.(interface{ SetWriteBuffer(int) error }); ok {
		_ = b.SetWriteBuffer(w.bytes)
	}
	return nc, rw, nil
}
