//go:build unix

package wsserver

import (
	"net"
	"syscall"
)

// dialLink connects like a network link rather than loopback: with Ethernet
// sized segments a small receive buffer pushes back on the sender, instead of
// stalling TCP on its persist timer. A large one stands for a link with deep
// queues, which lets the sender's buffer grow.
func dialLink(addr string, receive int) (net.Conn, error) {
	d := net.Dialer{Control: func(_, _ string, c syscall.RawConn) error {
		var serr error
		if err := c.Control(func(fd uintptr) {
			serr = syscall.SetsockoptInt(int(fd), syscall.IPPROTO_TCP, syscall.TCP_MAXSEG, 1448)
			if serr == nil {
				serr = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_RCVBUF, receive)
			}
		}); err != nil {
			return err
		}
		return serr
	}}
	return d.Dial("tcp", addr)
}
