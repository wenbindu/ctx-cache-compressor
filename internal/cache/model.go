package cache

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"
)

const SummaryPrefix = "[CONTEXT SUMMARY]"

type Message struct {
	Role             string          `json:"role"`
	Content          json.RawMessage `json:"content,omitempty"`
	ReasoningContent string          `json:"reasoning_content,omitempty"`
	ToolCalls        []ToolCall      `json:"tool_calls,omitempty"`
	ToolCallID       string          `json:"tool_call_id,omitempty"`
	Name             string          `json:"name,omitempty"`
}
type ToolCall struct {
	ID       string `json:"id"`
	Type     string `json:"type"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

func Text(role, content string) Message {
	b, _ := json.Marshal(content)
	return Message{Role: role, Content: b}
}
func (m Message) Text() string {
	var s string
	if json.Unmarshal(m.Content, &s) == nil {
		return s
	}
	var parts []struct {
		Text string `json:"text"`
	}
	_ = json.Unmarshal(m.Content, &parts)
	for _, p := range parts {
		s += p.Text
	}
	return s
}
func (m Message) final() bool { return m.Role == "assistant" && len(m.ToolCalls) == 0 }

// Variables keeps JSON values out of float64 so large integers survive compression.
type Variables map[string]json.RawMessage

// Turn captures the exact instructions and values effective at the user append.
// Once complete it is immutable, allowing compression without holding a lock.
type Turn struct {
	ID        int       `json:"id"`
	Prompt    string    `json:"prompt"`
	Variables Variables `json:"variables"`
	Messages  []Message `json:"messages"`
	Complete  bool      `json:"complete"`
}

// Memory summarizes one turn. Variables are copied by the host, never by the model.
type Memory struct {
	ID            int       `json:"id"`
	PromptSummary string    `json:"prompt_summary"`
	Summary       string    `json:"summary"`
	Variables     Variables `json:"variables"`
}
type Summary struct {
	ID            int    `json:"id"`
	PromptSummary string `json:"prompt_summary"`
	Summary       string `json:"summary"`
}
type CompressionInput struct {
	Turns []Turn `json:"turns"`
}
type Trace struct {
	At           time.Time `json:"at"`
	Kind         string    `json:"kind"`
	Message      string    `json:"message"`
	TurnCount    int       `json:"turn_count"`
	StableCount  int       `json:"stable_count"`
	PendingCount int       `json:"pending_count"`
}
type Evaluation struct {
	DurationMS   float64 `json:"duration_ms"`
	QueueMS      float64 `json:"queue_ms"`
	InputBytes   int     `json:"input_bytes"`
	OutputBytes  int     `json:"output_bytes"`
	SavedPercent float64 `json:"saved_percent"`
	BeforeTokens int     `json:"before_tokens_estimate"`
	AfterTokens  int     `json:"after_tokens_estimate"`
	Turns        int     `json:"turns"`
}

func encoded(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return b
}
func clone[T any](v T) T               { var out T; _ = json.Unmarshal(encoded(v), &out); return out }
func estimate(b []byte, chars int) int { return (utf8.RuneCount(b) + chars - 1) / chars }
func validateShape(m Message) error {
	switch m.Role {
	case "user", "system", "assistant", "tool":
	default:
		return fmt.Errorf("invalid role")
	}
	if len(m.Content) > 0 && !bytes.Equal(m.Content, []byte("null")) {
		var s string
		if json.Unmarshal(m.Content, &s) != nil {
			var parts []struct {
				Type string  `json:"type"`
				Text *string `json:"text"`
			}
			d := json.NewDecoder(bytes.NewReader(m.Content))
			d.DisallowUnknownFields()
			if err := d.Decode(&parts); err != nil {
				return fmt.Errorf("content must be text or text parts")
			}
			for _, p := range parts {
				if p.Type != "text" || p.Text == nil {
					return fmt.Errorf("only text parts are supported")
				}
			}
		}
	}
	if m.Role != "assistant" && (m.ToolCalls != nil || m.ReasoningContent != "") {
		return fmt.Errorf("tool_calls and reasoning_content require assistant")
	}
	if m.Role != "tool" && m.ToolCallID != "" {
		return fmt.Errorf("tool_call_id requires tool")
	}
	if m.ToolCalls != nil && len(m.ToolCalls) == 0 {
		return fmt.Errorf("tool_calls must not be empty")
	}
	if strings.TrimSpace(m.Text()) == "" && m.Role != "system" && len(m.ToolCalls) == 0 {
		return fmt.Errorf("message text must not be empty")
	}
	for _, c := range m.ToolCalls {
		var args map[string]json.RawMessage
		if c.ID == "" || c.Type != "function" || c.Function.Name == "" || json.Unmarshal([]byte(c.Function.Arguments), &args) != nil || args == nil {
			return fmt.Errorf("invalid function tool call")
		}
	}
	return nil
}

// validateSequence keeps tool requests and results inside the current user turn.
// A final assistant reply is allowed only after every issued call has a result.
func validateSequence(turn *Turn, m Message) error {
	if m.Role == "system" || m.Role == "user" {
		if turn != nil && !turn.Complete {
			return fmt.Errorf("current turn is unfinished")
		}
		return nil
	}
	if turn == nil || turn.Complete {
		return fmt.Errorf("append a user message first")
	}
	issued := map[string]string{}
	resolved := map[string]bool{}
	for _, old := range turn.Messages {
		for _, c := range old.ToolCalls {
			issued[c.ID] = c.Function.Name
		}
		if old.Role == "tool" {
			resolved[old.ToolCallID] = true
		}
	}
	if m.Role == "tool" {
		if m.ToolCallID == "" || m.Name == "" || issued[m.ToolCallID] != m.Name || resolved[m.ToolCallID] {
			return fmt.Errorf("tool result must match one unresolved call id and name")
		}
		return nil
	}
	for id := range issued {
		if !resolved[id] {
			return fmt.Errorf("resolve pending tool calls first")
		}
	}
	for _, call := range m.ToolCalls {
		if _, ok := issued[call.ID]; ok {
			return fmt.Errorf("duplicate tool call id")
		}
		issued[call.ID] = call.Function.Name
	}
	return nil
}
