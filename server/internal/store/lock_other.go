//go:build !unix

package store

import (
	"errors"
	"io"
)

// ErrLocked means another process holds the data dir.
var ErrLocked = errors.New("store: data dir is locked by another process")

// LockDir is unsupported without flock. Run the api with a data dir on Linux or
// macOS (the container image is Linux); elsewhere use FAULTLINE_DEV_INSECURE=1
// without API_DATA_DIR.
func LockDir(string) (io.Closer, error) {
	return nil, errors.New("store: data dir locking is not supported on this platform")
}
