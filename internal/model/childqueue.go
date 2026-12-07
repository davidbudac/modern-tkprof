package model

import (
	"encoding/binary"

	"github.com/davidbudac/modern-tkprof/internal/trace"
)

// childQueue holds the recursive calls of one depth that wait for their
// parent in an aggregate build (Builder.pendA). A PL/SQL block holds back
// every call it makes until it ends, and a batch loop makes millions: the
// 2.35 GB demo trace (docs/DEMO.md) has 15.4 million calls under one block,
// 0.86 GB as 56-byte ChildRecs (1.9 GB while the slice grew). The queue keeps
// them as varint deltas from the previous record, in chunks that are never
// copied: about 7 bytes a call.
//
// A record is a header byte, then the fields that differ from the previous
// record: bits 0-4 the call kind (31: the kind follows as a byte), bit 5 the
// id is the previous id + 1, bit 6 same cursor, bit 7 same context; then
// zigzag varints of the id, cursor and context deltas (when their bit is
// clear), the tim delta, E, C and R. The encoder's previous record starts at
// zero after every reset, where the decoder starts too.
type childQueue struct {
	chunks [][]byte
	n      int // records

	// the previous record (encoder state)
	id, cursor, context ID
	tim                 int64

	rec ChildRec // drain's decoded record
}

const (
	childChunk   = 64 << 10
	childRecMax  = 2 + 3*binary.MaxVarintLen32 + 4*binary.MaxVarintLen64 // header, kind escape, 3 ids, tim, E, C, R
	cqKindMask   = 0x1f
	cqKindEscape = 0x1f
	cqNextID     = 1 << 5
	cqSameCursor = 1 << 6
	cqSameCtx    = 1 << 7
)

func zig(v int64) uint64 { return uint64(v<<1) ^ uint64(v>>63) }

func unzig(u uint64) int64 { return int64(u>>1) ^ -int64(u&1) }

// push appends r.
func (q *childQueue) push(r *ChildRec) {
	if len(q.chunks) == 0 || cap(q.chunks[len(q.chunks)-1])-len(q.chunks[len(q.chunks)-1]) < childRecMax {
		q.chunks = append(q.chunks, make([]byte, 0, childChunk))
	}
	c := q.chunks[len(q.chunks)-1]
	h := byte(r.Kind)
	if r.Kind >= cqKindEscape {
		h = cqKindEscape
	}
	if r.ID == q.id+1 {
		h |= cqNextID
	}
	if r.Cursor == q.cursor {
		h |= cqSameCursor
	}
	if r.Context == q.context {
		h |= cqSameCtx
	}
	c = append(c, h)
	if h&cqKindMask == cqKindEscape {
		c = append(c, byte(r.Kind))
	}
	if h&cqNextID == 0 {
		c = binary.AppendUvarint(c, zig(int64(r.ID)-int64(q.id)))
	}
	if h&cqSameCursor == 0 {
		c = binary.AppendUvarint(c, zig(int64(r.Cursor)-int64(q.cursor)))
	}
	if h&cqSameCtx == 0 {
		c = binary.AppendUvarint(c, zig(int64(r.Context)-int64(q.context)))
	}
	c = binary.AppendUvarint(c, zig(r.Tim-q.tim))
	c = binary.AppendUvarint(c, zig(r.E))
	c = binary.AppendUvarint(c, zig(r.C))
	c = binary.AppendUvarint(c, zig(r.R))
	q.chunks[len(q.chunks)-1] = c
	q.id, q.cursor, q.context, q.tim = r.ID, r.Cursor, r.Context, r.Tim
	q.n++
}

// drain hands every record to s.Child(rec, parent) in push order and empties
// the queue. The record is reused (Sink.Child must not keep it).
func (q *childQueue) drain(s Sink, parent *Call) {
	r := &q.rec
	*r = ChildRec{}
	for _, c := range q.chunks {
		for i := 0; i < len(c); {
			h := c[i]
			i++
			r.Kind = trace.CallKind(h & cqKindMask)
			if h&cqKindMask == cqKindEscape {
				r.Kind = trace.CallKind(c[i])
				i++
			}
			if h&cqNextID != 0 {
				r.ID++
			} else {
				r.ID = ID(int64(r.ID) + unzig(uvarint(c, &i)))
			}
			if h&cqSameCursor == 0 {
				r.Cursor = ID(int64(r.Cursor) + unzig(uvarint(c, &i)))
			}
			if h&cqSameCtx == 0 {
				r.Context = ID(int64(r.Context) + unzig(uvarint(c, &i)))
			}
			r.Tim += unzig(uvarint(c, &i))
			r.E = unzig(uvarint(c, &i))
			r.C = unzig(uvarint(c, &i))
			r.R = unzig(uvarint(c, &i))
			s.Child(r, parent)
		}
	}
	q.reset()
}

func uvarint(c []byte, i *int) uint64 {
	v, n := binary.Uvarint(c[*i:])
	*i += n
	return v
}

// reset empties the queue. The first chunk is kept for the next records; the
// others go to the collector (a block that held millions of calls back does
// not keep their memory).
func (q *childQueue) reset() {
	if len(q.chunks) > 0 {
		q.chunks[0] = q.chunks[0][:0]
		clear(q.chunks[1:])
		q.chunks = q.chunks[:1]
	}
	q.n = 0
	q.id, q.cursor, q.context, q.tim = 0, 0, 0, 0
}

// idQueue is childQueue for a build that keeps its calls (Builder.pendingDepth):
// the ids of the calls of one depth waiting for their parent, in chunks that
// are never copied (a growing slice of 15 million ids allocated 0.3 GB on the
// way to its 62 MB).
type idQueue struct {
	chunks [][]ID
	n      int
}

const idChunk = 16 << 10

func (q *idQueue) push(id ID) {
	if len(q.chunks) == 0 || len(q.chunks[len(q.chunks)-1]) == cap(q.chunks[len(q.chunks)-1]) {
		q.chunks = append(q.chunks, make([]ID, 0, idChunk))
	}
	q.chunks[len(q.chunks)-1] = append(q.chunks[len(q.chunks)-1], id)
	q.n++
}

// reset empties the queue, keeping the first chunk (see childQueue.reset).
func (q *idQueue) reset() {
	if len(q.chunks) > 0 {
		q.chunks[0] = q.chunks[0][:0]
		clear(q.chunks[1:])
		q.chunks = q.chunks[:1]
	}
	q.n = 0
}
