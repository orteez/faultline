package store

import "container/list"

// blobMeta is the index entry for one stored blob.
type blobMeta struct {
	id      string
	charge  int64 // bytes counted against the quota
	modNano int64 // write time
}

// quotaIndex tracks blob sizes and ages and picks eviction victims. Each kind
// keeps its blobs in write order, oldest at the front. Not safe for concurrent
// use; the owning store locks around it.
type quotaIndex struct {
	quota int64
	used  map[Kind]int64
	order map[Kind]*list.List
	byID  map[Kind]map[string]*list.Element
}

func newQuotaIndex(quota int64) *quotaIndex {
	q := &quotaIndex{
		quota: quota,
		used:  make(map[Kind]int64),
		order: make(map[Kind]*list.List),
		byID:  make(map[Kind]map[string]*list.Element),
	}
	for _, k := range kinds {
		q.order[k] = list.New()
		q.byID[k] = make(map[string]*list.Element)
	}
	return q
}

func (q *quotaIndex) has(kind Kind, id string) bool {
	_, ok := q.byID[kind][id]
	return ok
}

func (q *quotaIndex) total() int64 {
	var n int64
	for _, u := range q.used {
		n += u
	}
	return n
}

func (q *quotaIndex) kindLimit(kind Kind) int64 {
	switch kind {
	case KindDesync:
		return q.quota / desyncShare
	case KindReplay:
		return q.quota - q.quota/desyncShare
	default:
		return q.quota / playerShare
	}
}

// add appends a blob as the newest of its kind, replacing any entry with the
// same id.
func (q *quotaIndex) add(kind Kind, m blobMeta) {
	q.remove(kind, m.id)
	q.byID[kind][m.id] = q.order[kind].PushBack(m)
	q.used[kind] += m.charge
}

func (q *quotaIndex) remove(kind Kind, id string) {
	el, ok := q.byID[kind][id]
	if !ok {
		return
	}
	q.used[kind] -= el.Value.(blobMeta).charge
	q.order[kind].Remove(el)
	delete(q.byID[kind], id)
}

// reserve evicts old blobs until a write of charge bytes under (kind, id) fits.
// The blob being replaced is never chosen. drop deletes a victim's data.
func (q *quotaIndex) reserve(kind Kind, id string, charge int64, drop func(Kind, string) error) error {
	if charge > q.kindLimit(kind) {
		return ErrNoSpace
	}
	var old int64
	if el, ok := q.byID[kind][id]; ok {
		old = el.Value.(blobMeta).charge
	}
	for q.used[kind]-old+charge > q.kindLimit(kind) {
		if err := q.evictOldest(kind, kind, id, drop); err != nil {
			return err
		}
	}
	for q.total()-old+charge > q.quota {
		evicted := false
		for _, victim := range playerKinds {
			err := q.evictOldest(victim, kind, id, drop)
			if err == nil {
				evicted = true
				break
			}
			if err != ErrNoSpace {
				return err
			}
		}
		if !evicted {
			return ErrNoSpace
		}
	}
	return nil
}

func (q *quotaIndex) evictOldest(victim, keepKind Kind, keepID string, drop func(Kind, string) error) error {
	for el := q.order[victim].Front(); el != nil; el = el.Next() {
		id := el.Value.(blobMeta).id
		if victim == keepKind && id == keepID {
			continue
		}
		if err := drop(victim, id); err != nil {
			return err
		}
		q.remove(victim, id)
		return nil
	}
	return ErrNoSpace
}

func (q *quotaIndex) count(kind Kind) int { return len(q.byID[kind]) }

func (q *quotaIndex) newest(kind Kind, n int) []string {
	l := q.order[kind]
	n = min(n, l.Len())
	if n <= 0 {
		return nil
	}
	out := make([]string, n)
	el := l.Back()
	for i := n - 1; i >= 0; i-- {
		out[i] = el.Value.(blobMeta).id
		el = el.Prev()
	}
	return out
}
