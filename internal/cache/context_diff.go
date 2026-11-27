package cache

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"strings"

	"ctx-cache-compressor/internal/contextdiff"
)

type ContextTurnRequest struct {
	ExpectedVersion string                  `json:"expected_version"`
	Completed       bool                    `json:"completed"`
	TurnID          int                     `json:"turn_id,omitempty"`
	Calls           []contextdiff.InputCall `json:"calls,omitempty"`
	Record          *contextdiff.Turn       `json:"record,omitempty"`
}

func diffView(s *session, records bool) map[string]any {
	out := map[string]any{"session_id": s.id, "mode": s.mode, "context_version": s.version(), "turn_count": s.turnCount,
		"revision": s.ledger.Revision, "context": clone(s.ledger.Head), "metrics": s.ledger.Metrics}
	if records {
		out["records"] = clone(s.ledger.Records)
	}
	return out
}

// Compute on immutable ledger state outside the session lock, then compare and
// swap against the logical version. Fetch never waits for diff generation.
func (a *Store) AppendContextTurn(id string, req ContextTurnRequest) (map[string]any, error) {
	if req.ExpectedVersion == "" || !req.Completed {
		return nil, fault(400, "expected_version and completed:true are required")
	}
	if (req.Record == nil) == (req.Calls == nil) {
		return nil, fault(400, "supply either calls or record")
	}
	if req.Record != nil && req.TurnID != 0 {
		return nil, fault(400, "turn_id is already part of record")
	}
	s, err := a.locked(id, false, true)
	if err != nil {
		return nil, err
	}
	if s.mode != "context-diff" {
		s.mu.Unlock()
		return nil, fault(409, "create a context-diff session first")
	}
	if s.version() != req.ExpectedVersion {
		s.mu.Unlock()
		return nil, fault(409, "context version changed; fetch and reconcile")
	}
	base := s.ledger
	s.mu.Unlock()
	var next *contextdiff.Ledger
	if req.Record != nil {
		next, err = base.Import(id, *req.Record, a.cfg.Server.MaxSessionBytes)
	} else {
		next, err = base.Append(id, req.TurnID, req.Calls, a.cfg.Server.MaxSessionBytes)
	}
	if err != nil {
		status := 400
		if strings.Contains(err.Error(), "size limit") {
			status = 413
		}
		if strings.Contains(err.Error(), "base_revision mismatch") {
			status = 409
		}
		return nil, fault(status, err.Error())
	}
	s, err = a.locked(id, false, true)
	if err != nil {
		return nil, err
	}
	defer s.mu.Unlock()
	// Diff generation released the lock; another write or session recreation may have won.
	if s.version() != req.ExpectedVersion || s.ledger != base {
		return nil, fault(409, "context version changed during diff generation; fetch and reconcile")
	}
	s.ledger = next
	s.turnCount = len(next.Records)
	s.revision++
	s.trace("context_turn_committed", fmt.Sprintf("turn %d: %d model inputs; revision %d; lossless replay verified", s.turnCount, len(next.Records[len(next.Records)-1].Calls), next.Revision))
	slog.Info("context diff committed", "session_id", id, "turn", s.turnCount, "revision", next.Revision, "saved_percent", next.Metrics.SavedPercent)
	out := diffView(s, false)
	out["record"] = clone(next.Records[len(next.Records)-1])
	return out, nil
}

func (a *Store) ContextTurns(id string) (map[string]any, error) {
	s, err := a.locked(id, false, false)
	if err != nil {
		return nil, err
	}
	defer s.mu.Unlock()
	if s.ledger == nil {
		return nil, fault(409, "session is not in context-diff mode")
	}
	return diffView(s, true), nil
}
func (a *Store) ContextRevision(id string, revision int) (map[string]any, error) {
	s, err := a.locked(id, false, false)
	if err != nil {
		return nil, err
	}
	if s.ledger == nil {
		s.mu.Unlock()
		return nil, fault(409, "session is not in context-diff mode")
	}
	ledger, version := s.ledger, s.version()
	s.mu.Unlock()
	// The response describes this captured version even if a newer turn arrives during replay.
	if revision < 1 || revision > ledger.Revision {
		return nil, fault(404, "input revision not found")
	}
	head, err := ledger.At(revision, a.cfg.Server.MaxSessionBytes)
	if err != nil {
		return nil, err
	}
	return map[string]any{"session_id": id, "context_version": version, "revision": revision, "context": head}, nil
}

func decodeContextTurn(w http.ResponseWriter, r *http.Request, v *ContextTurnRequest, limit int) bool {
	var raw json.RawMessage
	if !decode(w, r, &raw, limit, false) {
		return false
	}
	// Check duplicate keys and Unicode before struct decoding can discard that evidence.
	if _, err := contextdiff.Decode(raw); err != nil {
		write(w, 400, map[string]string{"error": err.Error()})
		return false
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		write(w, 400, map[string]string{"error": "invalid context turn: " + err.Error()})
		return false
	}
	return true
}

func (a *Store) contextDiffRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /sessions/{id}/context-turns", func(w http.ResponseWriter, r *http.Request) {
		var req ContextTurnRequest
		if !decodeContextTurn(w, r, &req, a.cfg.Server.MaxSessionBytes) {
			return
		}
		out, err := a.AppendContextTurn(r.PathValue("id"), req)
		respond(w, 200, out, err)
	})
	mux.HandleFunc("GET /sessions/{id}/context-turns", func(w http.ResponseWriter, r *http.Request) {
		out, err := a.ContextTurns(r.PathValue("id"))
		respond(w, 200, out, err)
	})
	mux.HandleFunc("GET /sessions/{id}/context-revisions/{revision}", func(w http.ResponseWriter, r *http.Request) {
		revision, err := strconv.Atoi(r.PathValue("revision"))
		if err != nil {
			write(w, 400, map[string]string{"error": "revision must be an integer"})
			return
		}
		out, err := a.ContextRevision(r.PathValue("id"), revision)
		respond(w, 200, out, err)
	})
}
