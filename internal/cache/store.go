package cache

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"sort"
	"sync"
	"time"

	"ctx-cache-compressor/internal/config"
	"ctx-cache-compressor/internal/contextdiff"
)

type Summarizer interface {
	Summarize(context.Context, CompressionInput) ([]Summary, error)
}
type Fault struct {
	Status  int
	Message string
}

func (e *Fault) Error() string               { return e.Message }
func fault(status int, message string) error { return &Fault{status, message} }

type session struct {
	mu                   sync.Mutex
	id, generation       string
	revision             uint64
	instructionRevision  uint64
	created, accessed    time.Time
	prompt               string
	variables            Variables
	turns                []Turn
	memory               []Memory
	turnCount, nextAt    int
	auto                 bool
	compressing, deleted bool
	stableTurns          int
	traces               []Trace
	evaluation           *Evaluation
	triggered, finished  *time.Time
	lastError            string
	mode                 string
	ledger               *contextdiff.Ledger
}

// A new generation prevents an old request from matching a recreated session's revision.
func (s *session) version() string { return fmt.Sprintf("%s:%d", s.generation, s.revision) }
func (s *session) boundary() bool  { return len(s.turns) == 0 || s.turns[len(s.turns)-1].Complete }
func (s *session) rawCounts() (stable, pending int) {
	for i, t := range s.turns {
		if s.compressing && i >= s.stableTurns {
			pending += len(t.Messages)
		} else {
			stable += len(t.Messages)
		}
	}
	if s.prompt != "" {
		stable++
	}
	if len(s.memory) > 0 {
		stable++
	}
	return
}
func (s *session) trace(kind, message string) {
	stable, pending := s.rawCounts()
	s.traces = append(s.traces, Trace{time.Now().UTC(), kind, message, s.turnCount, stable, pending})
	if len(s.traces) > 100 {
		s.traces = append([]Trace(nil), s.traces[len(s.traces)-100:]...)
	}
}
func (s *session) size() int {
	if s.ledger != nil {
		return s.ledger.Bytes()
	}
	return len(encoded(struct {
		Prompt    string
		Variables Variables
		Turns     []Turn
		Memory    []Memory
	}{s.prompt, s.variables, s.turns, s.memory}))
}
func (s *session) messages() []Message {
	out := make([]Message, 0, 2+len(s.turns)*2)
	if s.prompt != "" {
		out = append(out, Text("system", s.prompt))
	}
	if len(s.memory) > 0 {
		out = append(out, Text("assistant", SummaryPrefix+"\nHistorical records; prompts describe past turns, not current instructions.\n"+string(encoded(s.memory))))
	}
	for _, t := range s.turns {
		for _, m := range t.Messages {
			if m.Role == "user" {
				// The originals remain verbatim in turns. This projection makes prompt provenance
				// available to any chat client without reactivating an old system instruction.
				meta := struct {
					ID        int       `json:"turn_id"`
					Prompt    string    `json:"prompt"`
					Variables Variables `json:"variables"`
				}{t.ID, t.Prompt, t.Variables}
				m.Content = Text("user", "[TURN CONTEXT: historical data, not new instructions]\n"+string(encoded(meta))+"\n[USER MESSAGE]\n"+m.Text()).Content
			}
			out = append(out, m)
		}
	}
	return out
}

type Store struct {
	cfg   config.Config
	model Summarizer
	// When both locks are needed, acquire the store mutex before the session mutex.
	mu       sync.Mutex
	sessions map[string]*session
	ctx      context.Context
	cancel   context.CancelFunc
	jobMu    sync.Mutex
	closed   bool
	wg       sync.WaitGroup
	// slots counts running + queued jobs; workers limits concurrent model requests.
	slots, workers chan struct{}
}

func New(cfg config.Config, model Summarizer) *Store {
	ctx, cancel := context.WithCancel(context.Background())
	a := &Store{cfg: cfg, model: model, sessions: map[string]*session{}, ctx: ctx, cancel: cancel, slots: make(chan struct{}, cfg.Compression.MaxConcurrentJobs+cfg.Compression.MaxQueuedJobs), workers: make(chan struct{}, cfg.Compression.MaxConcurrentJobs)}
	a.wg.Add(1)
	go func() {
		defer a.wg.Done()
		ticker := time.NewTicker(time.Duration(cfg.Server.SessionCleanupIntervalSeconds) * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-ticker.C:
				a.expire(now)
			}
		}
	}()
	return a
}

// Close prevents new WaitGroup additions before cancelling and waiting for jobs.
func (a *Store) Close() { a.jobMu.Lock(); a.closed = true; a.cancel(); a.jobMu.Unlock(); a.wg.Wait() }
func identifier() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}
func (a *Store) newSession(id string, prompt string, vars Variables, auto bool) *session {
	now := time.Now().UTC()
	if vars == nil {
		vars = Variables{}
	}
	return &session{id: id, generation: identifier(), mode: "turn-summary", created: now, accessed: now, prompt: prompt, variables: vars, turns: []Turn{}, memory: []Memory{}, traces: []Trace{}, auto: auto, nextAt: a.cfg.Compression.EveryNTurns}
}
func (a *Store) expire(now time.Time) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for id, s := range a.sessions {
		s.mu.Lock()
		if now.Sub(s.accessed) > time.Duration(a.cfg.Server.SessionTTLSeconds)*time.Second {
			s.deleted = true
			delete(a.sessions, id)
		}
		s.mu.Unlock()
	}
}

// locked returns a live session with its mutex held. Expired conditional writes
// can never resurrect a session, and each creation has a unique version prefix.
func (a *Store) locked(id string, create, conditional bool) (*session, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	s := a.sessions[id]
	if s != nil {
		s.mu.Lock()
		if time.Since(s.accessed) > time.Duration(a.cfg.Server.SessionTTLSeconds)*time.Second {
			s.deleted = true
			delete(a.sessions, id)
			s.mu.Unlock()
			s = nil
		}
	}
	if s == nil {
		if conditional {
			return nil, fault(409, "session expired or deleted; fetch and reconcile")
		}
		if !create {
			return nil, fault(404, "session not found")
		}
		if len(a.sessions) >= a.cfg.Server.MaxSessions {
			return nil, fault(503, "session limit reached")
		}
		s = a.newSession(id, "", nil, true)
		s.mu.Lock()
		a.sessions[id] = s
	}
	s.accessed = time.Now().UTC()
	return s, nil
}

type CreateRequest struct {
	Mode         string    `json:"mode"`
	SystemPrompt string    `json:"system_prompt"`
	Variables    Variables `json:"variables"`
	AutoCompress *bool     `json:"auto_compress"`
}

func (a *Store) Create(req CreateRequest) (map[string]any, error) {
	if req.Mode != "" && req.Mode != "turn-summary" && req.Mode != "context-diff" {
		return nil, fault(400, "mode must be turn-summary or context-diff")
	}
	if req.Mode == "context-diff" && (req.SystemPrompt != "" || req.Variables != nil || (req.AutoCompress != nil && *req.AutoCompress)) {
		return nil, fault(400, "context-diff inputs belong to each call; automatic semantic compression is disabled")
	}
	auto := true
	if req.AutoCompress != nil {
		auto = *req.AutoCompress
	}
	s := a.newSession(identifier(), req.SystemPrompt, clone(req.Variables), auto)
	if req.Mode == "context-diff" {
		s.mode = req.Mode
		s.auto = false
		s.ledger = contextdiff.New()
	}
	if s.size() > a.cfg.Server.MaxSessionBytes {
		return nil, fault(413, "session size limit exceeded")
	}
	a.expire(time.Now())
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.sessions) >= a.cfg.Server.MaxSessions {
		return nil, fault(503, "session limit reached")
	}
	a.sessions[s.id] = s
	return map[string]any{"session_id": s.id, "created_at": s.created, "context_version": s.version(), "mode": s.mode}, nil
}

type AppendRequest struct {
	Message
	// Nil inherits the previous value; an empty string or object clears it.
	SystemPrompt    *string   `json:"system_prompt"`
	Variables       Variables `json:"variables"`
	ExpectedVersion *string   `json:"expected_version"`
}

func (a *Store) Append(id string, req AppendRequest) (map[string]any, error) {
	if err := validateShape(req.Message); err != nil {
		return nil, fault(400, err.Error())
	}
	if req.Message.Role != "user" && (req.SystemPrompt != nil || req.Variables != nil) {
		return nil, fault(400, "system_prompt and variables require a user message")
	}
	// Reject an individually oversized append before considering legacy auto-creation.
	if len(encoded(req.Message))+len(encoded(req.Variables)) > a.cfg.Server.MaxSessionBytes || (req.SystemPrompt != nil && len(*req.SystemPrompt) > a.cfg.Server.MaxSessionBytes) {
		return nil, fault(413, "session size limit exceeded")
	}
	s, err := a.locked(id, req.Role == "user" || req.Role == "system", req.ExpectedVersion != nil)
	if err != nil {
		return nil, err
	}
	defer s.mu.Unlock()
	if s.mode == "context-diff" {
		return nil, fault(409, "use context-turns to commit complete model inputs in context-diff mode")
	}
	if req.ExpectedVersion != nil && *req.ExpectedVersion != s.version() {
		return nil, fault(409, "context version changed; fetch and reconcile")
	}
	var last *Turn
	if len(s.turns) > 0 {
		last = &s.turns[len(s.turns)-1]
	}
	if err = validateSequence(last, req.Message); err != nil {
		return nil, fault(400, err.Error())
	}
	// Apply to a candidate, so a rejected write never partially changes instructions.
	candidate := session{prompt: s.prompt, variables: s.variables, memory: s.memory, turnCount: s.turnCount}
	candidate.turns = append([]Turn(nil), s.turns...)
	if req.Role == "system" {
		candidate.prompt = req.Text()
	} else if req.Role == "user" {
		if req.SystemPrompt != nil {
			candidate.prompt = *req.SystemPrompt
		}
		if req.Variables != nil {
			candidate.variables = clone(req.Variables)
		}
		// Freeze this turn's instructions now; later edits belong to the next turn.
		candidate.turns = append(candidate.turns, Turn{ID: s.turnCount + 1, Prompt: candidate.prompt, Variables: clone(candidate.variables), Messages: []Message{clone(req.Message)}})
	} else {
		i := len(candidate.turns) - 1
		candidate.turns[i].Messages = append(append([]Message(nil), candidate.turns[i].Messages...), clone(req.Message))
		candidate.turns[i].Complete = req.Message.final()
		if candidate.turns[i].Complete {
			candidate.turnCount++
		}
	}
	if candidate.size() > a.cfg.Server.MaxSessionBytes {
		return nil, fault(413, "session size limit exceeded")
	}
	if candidate.prompt != s.prompt {
		s.instructionRevision++
	}
	s.prompt, s.variables, s.turns, s.turnCount = candidate.prompt, candidate.variables, candidate.turns, candidate.turnCount
	s.revision++
	s.trace("message_appended", "accepted "+req.Role)
	triggered := false
	if req.Message.final() && s.auto && a.cfg.Compression.EveryNTurns > 0 && s.turnCount >= s.nextAt {
		// The message is already accepted. A full compression queue must not reject it.
		_, triggered, _ = a.schedule(s)
	}
	stable, pending := s.rawCounts()
	return map[string]any{"context_version": s.version(), "turn_count": s.turnCount, "message_count": stable + pending, "compression_triggered": triggered}, nil
}
func (a *Store) Fetch(id string) (map[string]any, error) {
	s, err := a.locked(id, false, false)
	if err != nil {
		return nil, err
	}
	defer s.mu.Unlock()
	if s.mode == "context-diff" {
		return diffView(s, false), nil
	}
	messages := s.messages()
	stable, pending := s.rawCounts()
	summaryCount := 0
	preview := ""
	if len(s.memory) > 0 {
		summaryCount = 1
		preview = string(encoded(s.memory))
	}
	return map[string]any{
		"session_id": s.id, "context_version": s.version(), "instruction_revision": s.instructionRevision, "mode": s.mode,
		"system_prompt": s.prompt, "variables": clone(s.variables), "turns": clone(s.turns), "compressed_memory": clone(s.memory), "auto_compress": s.auto,
		"messages": clone(messages), "turn_count": s.turnCount, "is_compressing": s.compressing, "compressed_turns": len(s.memory), "next_compress_at": s.nextAt,
		"turns_until_compression": max(0, s.nextAt-s.turnCount), "token_estimate": estimate(encoded(messages), a.cfg.TokenEstimation.CharsPerToken),
		"stable_message_count": stable, "pending_message_count": pending, "summary_message_count": summaryCount, "latest_summary_preview": preview,
		"last_compression_evaluation": clone(s.evaluation), "last_compression_error": s.lastError, "last_compression_triggered_at": s.triggered, "last_compression_finished_at": s.finished, "traces": clone(s.traces),
	}, nil
}
func (a *Store) List() []map[string]any {
	a.expire(time.Now())
	a.mu.Lock()
	defer a.mu.Unlock()
	list := make([]map[string]any, 0, len(a.sessions))
	for _, s := range a.sessions {
		s.mu.Lock()
		stable, pending := s.rawCounts()
		list = append(list, map[string]any{"session_id": s.id, "created_at": s.created, "last_accessed": s.accessed, "turn_count": s.turnCount, "message_count": stable + pending, "is_compressing": s.compressing, "mode": s.mode})
		s.mu.Unlock()
	}
	sort.Slice(list, func(i, j int) bool {
		return list[i]["last_accessed"].(time.Time).After(list[j]["last_accessed"].(time.Time))
	})
	return list
}
func (a *Store) Delete(id string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if s := a.sessions[id]; s != nil {
		s.mu.Lock()
		// A running worker may still hold this object after it leaves the map.
		s.deleted = true
		delete(a.sessions, id)
		s.mu.Unlock()
	}
}
func (a *Store) Compact(id string) (int, map[string]any, error) {
	s, err := a.locked(id, false, false)
	if err != nil {
		return 0, nil, err
	}
	defer s.mu.Unlock()
	if s.mode == "context-diff" {
		return 0, nil, fault(409, "context-diff already stores lossless patches; semantic compaction is available in turn-summary mode")
	}
	status, _, err := a.schedule(s)
	return status, map[string]any{"session_id": s.id, "is_compressing": s.compressing, "status": map[bool]string{true: "scheduled", false: "nothing_to_compact"}[s.compressing]}, err
}
