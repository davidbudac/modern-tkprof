package peek

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
)

// Caps bound how much of a file Capped reads: the first Head bytes and the
// last Tail bytes.
type Caps struct {
	Head, Tail int64
}

// DefaultCaps are what the peek of a file on an ssh host reads (the numbers
// are measured, see docs/REMOTE.md § Peeking at remote files): enough of the
// start for the prologue, the first sessions and the first tim= of every
// fixture, and of the end for the last tim=.
var DefaultCaps = Caps{Head: 64 << 10, Tail: 64 << 10}

// Capped is Read for a file that is read through a narrow pipe: it looks at
// the first c.Head and the last c.Tail bytes of the file and nothing else.
//
// A file of at most Head+Tail bytes is read whole (one read of size bytes)
// and summarised by Read: the result is exactly File's, Partial false. A
// larger one is Partial: the head is scanned the way Read scans a file (so
// the prologue, the first sessions' attributes, Kind as far as the head shows
// it, the first tim= and the anchor of the wall clock are the same), the last
// tim= comes from the tail, and what lies between is not looked at. Read the
// field comments of Summary for what Partial leaves open.
//
// r is read twice at most (the head, then the tail), each time with exactly
// the range asked for, so a ReaderAt that fetches ranges over a network
// moves no more than Head+Tail bytes.
func Capped(ctx context.Context, r io.ReaderAt, size int64, c Caps, s *Summary) error {
	if s.Sessions == nil {
		s.Sessions = []Session{}
	}
	if size <= c.Head+c.Tail {
		b, err := readAt(r, 0, size)
		if err != nil {
			return err
		}
		return Read(ctx, bytes.NewReader(b), size, s)
	}
	s.Partial = true
	head, err := readAt(r, 0, c.Head)
	if err != nil {
		return err
	}
	p, err := scanHead(ctx, head, s)
	if err != nil {
		return err
	}
	tail, err := readAt(r, size-c.Tail, c.Tail)
	if err != nil {
		return err
	}
	if i := bytes.IndexByte(tail, '\n'); i >= 0 { // it starts inside a line
		tail = tail[i+1:]
	}
	p.endOf(tail, size-int64(len(tail)))
	p.times()
	return nil
}

// scanHead looks at the start of a file the way Read scans a whole one, up to
// the last whole line of head: the prologue, the sessions' attributes, the
// first tim= and the anchor of the wall clock, Kind as far as the head shows it.
// The peeker is returned for the caller to read the end into, and times() is
// not called.
func scanHead(ctx context.Context, head []byte, s *Summary) (*peeker, error) {
	// whole lines only: a line cut by the end of the head would be read as a shorter one
	if i := bytes.LastIndexByte(head, '\n'); i >= 0 {
		head = head[:i+1]
	}
	p := newPeeker(s)
	if err := p.scan(ctx, bytes.NewReader(head), int64(len(head))); err != nil {
		return nil, err
	}
	// a file of dumps and nothing else: the sections of the head say it is one
	if p.diagHit && !p.record && !p.s.SQLTrace && p.s.OptDumps == 0 {
		if err := p.sections(ctx, bytes.NewReader(head), int64(len(head))); err != nil {
			p.setKind()
			return nil, err
		}
	}
	p.setKind()
	return p, nil
}

// CappedGzip is Capped for a gzip-compressed trace (x.trc.gz) read through a
// narrow pipe: it reads the first c.Head bytes of the compressed file and
// unpacks them, so that is all the wire carries whatever the file's size. The
// end of a gzip stream cannot be reached without reading all of it, so the
// summary of a file that does not end inside those bytes is Partial and has
// no end: Kind, the prologue, the first session and Start are those of the
// first c.Head bytes of the trace, SessionCount a lower bound, End and
// ElapsedUs unset. A file whose compressed bytes fit in c.Head and unpack to
// at most c.Head bytes is read whole, and the summary is exactly Read's.
// Size and Modified are the caller's (the compressed file's).
func CappedGzip(ctx context.Context, r io.ReaderAt, size int64, c Caps, s *Summary) error {
	if s.Sessions == nil {
		s.Sessions = []Session{}
	}
	n := min(size, c.Head)
	raw, err := readAt(r, 0, n)
	if err != nil {
		return err
	}
	zr, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		return fmt.Errorf("not a gzip file (%v)", err)
	}
	var out bytes.Buffer
	_, err = io.Copy(&out, io.LimitReader(zr, c.Head+1))
	truncated := errors.Is(err, io.ErrUnexpectedEOF) // the compressed bytes ended inside the stream: what came out is the start
	if err != nil && !(truncated && out.Len() > 0) {
		return fmt.Errorf("gzip: %v", err)
	}
	if !truncated && n == size && int64(out.Len()) <= c.Head {
		return Read(ctx, bytes.NewReader(out.Bytes()), int64(out.Len()), s)
	}
	s.Partial = true
	b := out.Bytes()
	if int64(len(b)) > c.Head {
		b = b[:c.Head]
	}
	p, err := scanHead(ctx, b, s)
	if err != nil {
		return err
	}
	p.times()
	s.End, s.ElapsedUs = nil, 0 // the end of the head is not the end of the file
	return nil
}

// endOf takes what the end of the file says about the traced time: its last
// tim=, and the last timestamp markers there (a marker that carries a time
// anchors the next tim, as it does for the first of the file). The tail is
// read by a peeker of its own that only the times are taken from, so the
// sessions and dumps in the tail are not counted twice or out of order.
func (p *peeker) endOf(tail []byte, base int64) {
	if tim, ok := lastTim(tail); ok && p.hasFirst {
		p.lastTim, p.hasLast = tim, true
	}
	t := newPeeker(&Summary{Sessions: []Session{}})
	t.header = false
	t.region(tail, base)
	if t.lastMarker != nil {
		p.lastMarker = t.lastMarker
	}
	if t.anchored {
		if !p.anchored { // the head had no timestamp before its first tim: the end's offset stands for the start's too
			p.firstOff, p.anchored = t.firstOff, true
		}
		p.lastOff = t.lastOff
	}
}

// readAt reads exactly n bytes at off (r is a file of at least off+n bytes).
func readAt(r io.ReaderAt, off, n int64) ([]byte, error) {
	b := make([]byte, n)
	k, err := r.ReadAt(b, off)
	if int64(k) == n {
		return b, nil
	}
	if err == nil || errors.Is(err, io.EOF) {
		err = io.ErrUnexpectedEOF
	}
	return nil, err
}
