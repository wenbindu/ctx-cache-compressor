package cache

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"time"
)

// schedule is called with s.mu held. Admission never waits for the model or queue.
func (a *Store) schedule(s *session) (int, bool, error) {
	if s.compressing {
		return 202, false, nil
	}
	if !s.boundary() {
		return 0, false, fault(409, "finish the current turn before compression")
	}
	count := len(s.turns) - a.cfg.Compression.KeepRecentTurns
	if count <= 0 {
		return 200, false, nil
	}
	a.jobMu.Lock()
	defer a.jobMu.Unlock()
	if a.closed {
		return 0, false, fault(503, "service is shutting down")
	}
	select {
	case a.slots <- struct{}{}:
	default:
		return 0, false, fault(503, "compression queue is full")
	}
	turns := clone(s.turns[:count])
	// Reasoning is provider continuation metadata, not conversation evidence.
	for i := range turns {
		for j := range turns[i].Messages {
			turns[i].Messages[j].ReasoningContent = ""
		}
	}
	s.compressing = true
	// This includes retained recent turns; only appends after this point are pending.
	s.stableTurns = len(s.turns)
	s.lastError = ""
	s.evaluation = nil
	now := time.Now().UTC()
	s.triggered = &now
	s.trace("compression_triggered", fmt.Sprintf("queued %d completed turns including their prompts and variables", count))
	a.wg.Add(1)
	go func() {
		defer a.wg.Done()
		defer func() { <-a.slots }()
		// Wait outside s.mu. The model timeout starts once a worker slot is available.
		select {
		case a.workers <- struct{}{}:
			defer func() { <-a.workers }()
		case <-a.ctx.Done():
			a.finish(s, turns, nil, a.ctx.Err(), now, now)
			return
		}
		a.compress(s, turns, now)
	}()
	return 202, true, nil
}
func (a *Store) compress(s *session, turns []Turn, queued time.Time) {
	started := time.Now()
	var summaries []Summary
	var err error
	for attempt := 0; attempt <= a.cfg.Compression.MaxRetries; attempt++ {
		ctx, cancel := context.WithTimeout(a.ctx, time.Duration(a.cfg.Compression.LLMTimeoutSeconds)*time.Second)
		summaries, err = a.model.Summarize(ctx, CompressionInput{Turns: turns})
		cancel()
		if err == nil || a.ctx.Err() != nil {
			break
		}
		if permanent, ok := err.(interface{ Permanent() bool }); ok && permanent.Permanent() {
			break
		}
		if attempt < a.cfg.Compression.MaxRetries {
			select {
			case <-a.ctx.Done():
			case <-time.After(time.Duration(attempt+1) * 100 * time.Millisecond):
			}
		}
	}
	a.finish(s, turns, summaries, err, queued, started)
}
func (a *Store) finish(s *session, turns []Turn, summaries []Summary, err error, queued, started time.Time) {
	memory := make([]Memory, 0, len(turns))
	if err == nil && len(summaries) != len(turns) {
		err = fmt.Errorf("summary must contain exactly one record per turn")
	}
	if err == nil {
		for i, t := range turns {
			result := summaries[i]
			if result.ID != t.ID || strings.TrimSpace(result.Summary) == "" || (t.Prompt != "" && strings.TrimSpace(result.PromptSummary) == "") {
				err = fmt.Errorf("summary lost turn identity or prompt provenance")
				break
			}
			// Copy variables from the snapshot, never from model-written JSON.
			memory = append(memory, Memory{ID: t.ID, PromptSummary: result.PromptSummary, Summary: result.Summary, Variables: t.Variables})
		}
	}
	inputBytes, outputBytes := len(encoded(turns)), len(encoded(memory))
	if err == nil && outputBytes >= inputBytes {
		err = fmt.Errorf("summary is not smaller than the original turns")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.compressing = false
	now := time.Now().UTC()
	s.finished = &now
	// Failed jobs also wait for the next configured turn interval before an automatic retry.
	s.nextAt = s.turnCount + a.cfg.Compression.EveryNTurns
	if s.deleted {
		return
	}
	// Completed turns are immutable; concurrent appends only extend the suffix.
	if err == nil && (len(s.turns) < len(turns) || s.turns[0].ID != turns[0].ID) {
		err = fmt.Errorf("compression snapshot is stale")
	}
	if err != nil {
		s.lastError = err.Error()
		s.trace("compression_failed", s.lastError)
		slog.Warn("compression failed; original turns retained", "session_id", s.id, "error", s.lastError)
		return
	}
	before := estimate(encoded(s.messages()), a.cfg.TokenEstimation.CharsPerToken)
	// Change only the stored representation: keep the active prompt and logical version.
	s.memory = append(s.memory, memory...)
	s.turns = append([]Turn{}, s.turns[len(turns):]...)
	after := estimate(encoded(s.messages()), a.cfg.TokenEstimation.CharsPerToken)
	s.evaluation = &Evaluation{DurationMS: float64(time.Since(started).Microseconds()) / 1000, QueueMS: float64(started.Sub(queued).Microseconds()) / 1000, InputBytes: inputBytes, OutputBytes: outputBytes, SavedPercent: 100 * (1 - float64(outputBytes)/float64(inputBytes)), BeforeTokens: before, AfterTokens: after, Turns: len(turns)}
	slog.Info("compression completed", "session_id", s.id, "turns", len(turns), "input_bytes", inputBytes, "output_bytes", outputBytes, "duration_ms", s.evaluation.DurationMS)
	s.trace("compression_succeeded", fmt.Sprintf("compressed %d turns; saved %.1f%% of region bytes", len(turns), s.evaluation.SavedPercent))
}
