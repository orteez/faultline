//go:build !unix

package wsserver

import "net"

// dialLink leaves the buffers alone: the slow link tests are only as strict as
// the operating system's defaults here.
func dialLink(addr string, _ int) (net.Conn, error) { return net.Dial("tcp", addr) }
