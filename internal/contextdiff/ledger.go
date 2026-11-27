package contextdiff

import (
	"encoding/json"
	"fmt"
	"time"
)

const Schema = "context-diff/v1"

type Output struct {
	Messages []json.RawMessage `json:"messages"`
}

// InputCall separates what the model received from what it produced.
// The caller includes previous outputs in later inputs when appropriate.
type InputCall struct {
	Context json.RawMessage `json:"context"`
	Output  Output          `json:"output"`
}
type Call struct {
	Revision    int             `json:"revision"`
	Kind        string          `json:"kind"`
	Context     json.RawMessage `json:"context,omitempty"`
	DiffContext *Delta          `json:"diff_context,omitempty"`
	Output      Output          `json:"output"`
}
type Turn struct {
	Schema    string `json:"schema"`
	SessionID string `json:"session_id"`
	TurnID    int    `json:"turn_id"`
	Calls     []Call `json:"calls"`
}
type Metrics struct {
	Calls            int     `json:"calls"`
	Operations       int     `json:"operations"`
	FullInputBytes   int     `json:"full_input_bytes"`
	StoredInputBytes int     `json:"stored_input_bytes"`
	SavedPercent     float64 `json:"saved_percent"`
	DurationMS       float64 `json:"duration_ms"`
	Verified         bool    `json:"verified"`
}

// Ledger is immutable after publication. Head caches the latest input for fetch;
// Revision counts model calls, while Records groups those calls by user turn.
type Ledger struct {
	Records  []Turn          `json:"records"`
	Head     json.RawMessage `json:"head"`
	Revision int             `json:"revision"`
	Metrics  Metrics         `json:"metrics"`
}

func New() *Ledger           { return &Ledger{Records: []Turn{}, Head: json.RawMessage("null")} }
func (l *Ledger) Bytes() int { return len(encode(l)) }

func validOutput(output Output, final bool) error {
	if len(output.Messages) == 0 || len(output.Messages) > 256 {
		return fmt.Errorf("output needs 1–256 completed assistant messages")
	}
	for _, raw := range output.Messages {
		v, err := Decode(raw)
		if err != nil {
			return err
		}
		if err = validateMessage(v, true); err != nil {
			return err
		}
		if final {
			if _, exists := v.(map[string]any)["tool_calls"]; exists {
				return fmt.Errorf("last call must finish the turn, not request a tool")
			}
		}
	}
	return nil
}

// Append generates a record from the full inputs supplied by the calling app.
// l remains immutable so the cache can compute this outside its session lock.
func (l *Ledger) Append(session string, turnID int, inputs []InputCall, maxBytes int) (*Ledger, error) {
	started := time.Now()
	if turnID != len(l.Records)+1 {
		return nil, fmt.Errorf("turn_id must be %d", len(l.Records)+1)
	}
	if len(inputs) == 0 || len(inputs) > MaxCalls {
		return nil, fmt.Errorf("turn needs 1–%d calls", MaxCalls)
	}
	record := Turn{Schema: Schema, SessionID: session, TurnID: turnID, Calls: []Call{}}
	head := l.Head
	revision := l.Revision
	for i, input := range inputs {
		if len(input.Context) > maxBytes {
			return nil, fmt.Errorf("context exceeds size limit")
		}
		v, err := Context(input.Context)
		if err != nil {
			return nil, fmt.Errorf("call %d: %w", i+1, err)
		}
		if err = validOutput(input.Output, i == len(inputs)-1); err != nil {
			return nil, err
		}
		current := encode(v)
		call := Call{Revision: revision + 1, Output: input.Output}
		if revision == 0 {
			call.Kind = "snapshot"
			call.Context = current
		} else {
			ops, err := Generate(head, current)
			if err != nil {
				return nil, err
			}
			call.Kind = "patch"
			call.DiffContext = &Delta{BaseRevision: revision, Ops: ops}
			// Replay generated patches too; valid operations alone do not prove equivalence.
			applied, err := Apply(head, revision, *call.DiffContext, maxBytes)
			if err != nil {
				return nil, err
			}
			if !Equal(applied, current) {
				return nil, fmt.Errorf("generated patch failed reconstruction check")
			}
		}
		record.Calls = append(record.Calls, call)
		head = current
		revision++
	}
	next, err := l.Import(session, record, maxBytes)
	if err == nil {
		next.Metrics.DurationMS = l.Metrics.DurationMS + float64(time.Since(started).Microseconds())/1000
		if next.Bytes() > maxBytes {
			return nil, fmt.Errorf("context ledger exceeds session size limit")
		}
	}
	return next, err
}

// Import validates and replays a completed turn atomically; output is never
// appended to the context implicitly. This also accepts exported JSONL records.
func (l *Ledger) Import(session string, record Turn, maxBytes int) (*Ledger, error) {
	started := time.Now()
	// Own all caller-provided memory and validate duplicate keys/Unicode in values.
	data := encode(record)
	if _, err := Decode(data); err != nil {
		return nil, err
	}
	var owned Turn
	if err := json.Unmarshal(data, &owned); err != nil {
		return nil, err
	}
	record = owned
	if record.Schema != Schema || record.SessionID != session {
		return nil, fmt.Errorf("schema or session_id mismatch")
	}
	if record.TurnID != len(l.Records)+1 {
		return nil, fmt.Errorf("turn_id must be %d", len(l.Records)+1)
	}
	if len(record.Calls) == 0 || len(record.Calls) > MaxCalls {
		return nil, fmt.Errorf("turn needs 1–%d calls", MaxCalls)
	}
	// Build a candidate ledger so a failure in any call discards the whole turn.
	next := &Ledger{Records: append(append([]Turn{}, l.Records...), record), Head: l.Head, Revision: l.Revision, Metrics: l.Metrics}
	for i, call := range record.Calls {
		if call.Revision != next.Revision+1 {
			return nil, fmt.Errorf("revision must be %d", next.Revision+1)
		}
		if err := validOutput(call.Output, i == len(record.Calls)-1); err != nil {
			return nil, err
		}
		if next.Revision == 0 {
			if call.Kind != "snapshot" || call.DiffContext != nil {
				return nil, fmt.Errorf("first call requires a snapshot only")
			}
			v, err := Context(call.Context)
			if err != nil {
				return nil, err
			}
			next.Head = encode(v)
			next.Metrics.StoredInputBytes += len(next.Head)
		} else {
			if call.Kind != "patch" || call.DiffContext == nil || len(call.Context) != 0 {
				return nil, fmt.Errorf("subsequent calls require a patch only")
			}
			head, err := Apply(next.Head, next.Revision, *call.DiffContext, maxBytes)
			if err != nil {
				return nil, err
			}
			next.Head = head
			next.Metrics.StoredInputBytes += len(encode(call.DiffContext))
			next.Metrics.Operations += len(call.DiffContext.Ops)
		}
		if len(next.Head) > maxBytes {
			return nil, fmt.Errorf("context exceeds size limit")
		}
		next.Revision = call.Revision
		next.Metrics.FullInputBytes += len(next.Head)
		next.Metrics.Calls++
	}
	if next.Metrics.FullInputBytes > 0 {
		// This compares input encodings only; it excludes outputs, metadata and Head's cache.
		next.Metrics.SavedPercent = 100 * (1 - float64(next.Metrics.StoredInputBytes)/float64(next.Metrics.FullInputBytes))
	}
	next.Metrics.DurationMS += float64(time.Since(started).Microseconds()) / 1000
	next.Metrics.Verified = true
	if next.Bytes() > maxBytes {
		return nil, fmt.Errorf("context ledger exceeds session size limit")
	}
	return next, nil
}

// At returns an owned copy of the requested model input, without its output messages.
func (l *Ledger) At(revision, maxBytes int) (json.RawMessage, error) {
	if revision < 1 || revision > l.Revision {
		return nil, fmt.Errorf("revision not found")
	}
	if revision == l.Revision {
		return append(json.RawMessage{}, l.Head...), nil
	}
	var head json.RawMessage
	current := 0
	for _, record := range l.Records {
		for _, call := range record.Calls {
			if current == 0 {
				head = append(json.RawMessage{}, call.Context...)
			} else {
				var err error
				head, err = Apply(head, current, *call.DiffContext, maxBytes)
				if err != nil {
					return nil, err
				}
			}
			current = call.Revision
			if current == revision {
				return head, nil
			}
		}
	}
	return nil, fmt.Errorf("revision not found")
}
