// Package contextdiff stores model inputs as an initial snapshot and lossless patches.
package contextdiff

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

const MaxOperations = 4096
const MaxCalls = 32

// Decode rejects ambiguities that encoding/json normally tolerates: duplicate
// keys, invalid UTF-8, and unpaired surrogate escapes. Numbers stay json.Number.
func Decode(data []byte) (any, error) {
	if !json.Valid(data) || !utf8.Valid(data) {
		return nil, fmt.Errorf("invalid JSON or UTF-8")
	}
	// encoding/json replaces unpaired surrogate escapes with U+FFFD; reject them before decoding.
	for i := 0; i < len(data); i++ {
		if data[i] != '"' {
			continue
		}
		for i++; i < len(data) && data[i] != '"'; i++ {
			if data[i] != '\\' {
				continue
			}
			i++
			if data[i] != 'u' {
				continue
			}
			n, _ := strconv.ParseUint(string(data[i+1:i+5]), 16, 16)
			i += 4
			if n >= 0xdc00 && n <= 0xdfff {
				return nil, fmt.Errorf("unpaired Unicode surrogate")
			}
			if n >= 0xd800 && n <= 0xdbff {
				if i+6 >= len(data) || string(data[i+1:i+3]) != "\\u" {
					return nil, fmt.Errorf("unpaired Unicode surrogate")
				}
				lo, err := strconv.ParseUint(string(data[i+3:i+7]), 16, 16)
				if err != nil || lo < 0xdc00 || lo > 0xdfff {
					return nil, fmt.Errorf("unpaired Unicode surrogate")
				}
				i += 6
			}
		}
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	v, err := readValue(d, 0)
	if err != nil {
		return nil, err
	}
	if _, err = d.Token(); err != io.EOF {
		return nil, fmt.Errorf("expected one JSON value")
	}
	return v, nil
}

func readValue(d *json.Decoder, depth int) (any, error) {
	if depth > 64 {
		return nil, fmt.Errorf("JSON nesting exceeds 64")
	}
	t, err := d.Token()
	if err != nil {
		return nil, err
	}
	if n, ok := t.(json.Number); ok && len(n) > 1024 {
		return nil, fmt.Errorf("number exceeds 1024 characters")
	}
	if delim, ok := t.(json.Delim); ok {
		switch delim {
		case '{':
			m := map[string]any{}
			for d.More() {
				key, err := d.Token()
				if err != nil {
					return nil, err
				}
				k := key.(string)
				if _, exists := m[k]; exists {
					return nil, fmt.Errorf("duplicate JSON key %q", k)
				}
				v, err := readValue(d, depth+1)
				if err != nil {
					return nil, err
				}
				m[k] = v
			}
			_, err := d.Token()
			return m, err
		case '[':
			a := []any{}
			for d.More() {
				v, err := readValue(d, depth+1)
				if err != nil {
					return nil, err
				}
				a = append(a, v)
			}
			_, err := d.Token()
			return a, err
		}
	}
	return t, nil
}

func encode(v any) json.RawMessage {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return b
}

// Normalize decimal notation without expanding powers of ten or using float64.
// This key is only for equality (1, 1.0 and 1e0); it does not rewrite json.Number.
func numberKey(n json.Number) string {
	s := string(n)
	neg := strings.HasPrefix(s, "-")
	s = strings.TrimPrefix(s, "-")
	exp := new(big.Int)
	if i := strings.IndexAny(s, "eE"); i >= 0 {
		exp.SetString(strings.TrimPrefix(s[i+1:], "+"), 10)
		s = s[:i]
	}
	if i := strings.IndexByte(s, '.'); i >= 0 {
		exp.Sub(exp, big.NewInt(int64(len(s)-i-1)))
		s = s[:i] + s[i+1:]
	}
	s = strings.TrimLeft(s, "0")
	if s == "" {
		return "0"
	}
	trimmed := strings.TrimRight(s, "0")
	exp.Add(exp, big.NewInt(int64(len(s)-len(trimmed))))
	if neg {
		trimmed = "-" + trimmed
	}
	return trimmed + "e" + exp.String()
}

func equal(a, b any) bool {
	switch x := a.(type) {
	case nil:
		return b == nil
	case json.Number:
		y, ok := b.(json.Number)
		return ok && numberKey(x) == numberKey(y)
	case string:
		y, ok := b.(string)
		return ok && x == y
	case bool:
		y, ok := b.(bool)
		return ok && x == y
	case []any:
		y, ok := b.([]any)
		if !ok || len(x) != len(y) {
			return false
		}
		for i := range x {
			if !equal(x[i], y[i]) {
				return false
			}
		}
		return true
	case map[string]any:
		y, ok := b.(map[string]any)
		if !ok || len(x) != len(y) {
			return false
		}
		for k, v := range x {
			w, ok := y[k]
			if !ok || !equal(v, w) {
				return false
			}
		}
		return true
	}
	return false
}

func Equal(a, b json.RawMessage) bool {
	x, err := Decode(a)
	if err != nil {
		return false
	}
	y, err := Decode(b)
	return err == nil && equal(x, y)
}
func keys(m map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
func escape(s string) string { return strings.ReplaceAll(strings.ReplaceAll(s, "~", "~0"), "/", "~1") }

func validateContext(v any) error {
	m, ok := v.(map[string]any)
	if !ok || len(m) != 5 {
		return fmt.Errorf("context requires prompt, messages, tools, parameters, inputs")
	}
	for _, name := range []string{"prompt", "messages", "tools"} {
		if _, ok := m[name].([]any); !ok {
			return fmt.Errorf("%s must be an array", name)
		}
	}
	for _, name := range []string{"parameters", "inputs"} {
		if _, ok := m[name].(map[string]any); !ok {
			return fmt.Errorf("%s must be an object", name)
		}
	}
	for _, p := range m["prompt"].([]any) {
		b, ok := p.(map[string]any)
		if !ok {
			return fmt.Errorf("prompt block must be an object")
		}
		if b["role"] != "system" && b["role"] != "developer" {
			return fmt.Errorf("prompt role must be system or developer")
		}
		if _, ok := b["content"].(string); !ok {
			return fmt.Errorf("prompt content must be text")
		}
	}
	for _, t := range m["tools"].([]any) {
		if _, ok := t.(map[string]any); !ok {
			return fmt.Errorf("tool definition must be an object")
		}
	}
	for _, raw := range m["messages"].([]any) {
		if err := validateMessage(raw, false); err != nil {
			return err
		}
	}
	return nil
}

func validateMessage(raw any, output bool) error {
	m, ok := raw.(map[string]any)
	if !ok {
		return fmt.Errorf("message must be an object")
	}
	role, _ := m["role"].(string)
	if output && role != "assistant" {
		return fmt.Errorf("output messages must be assistant messages")
	}
	if role != "user" && role != "assistant" && role != "tool" {
		return fmt.Errorf("unsupported conversation role %q", role)
	}
	content, hasContent := m["content"]
	if hasContent && content != nil {
		switch content.(type) {
		case string, []any:
		default:
			return fmt.Errorf("message content must be text, content parts or null")
		}
	}
	calls, hasCalls := m["tool_calls"]
	if !hasContent && !hasCalls {
		return fmt.Errorf("message needs content or tool_calls")
	}
	if hasCalls {
		a, ok := calls.([]any)
		if !ok || len(a) == 0 || role != "assistant" {
			return fmt.Errorf("invalid assistant tool_calls")
		}
		ids := map[string]bool{}
		for _, c := range a {
			t, ok := c.(map[string]any)
			if !ok {
				return fmt.Errorf("tool call must be an object")
			}
			id, _ := t["id"].(string)
			if id == "" || ids[id] {
				return fmt.Errorf("tool calls need unique nonempty IDs")
			}
			ids[id] = true
		}
	}
	if role == "tool" {
		if id, ok := m["tool_call_id"].(string); !ok || id == "" {
			return fmt.Errorf("tool result needs tool_call_id")
		}
	}
	return nil
}

func Context(data json.RawMessage) (any, error) {
	v, err := Decode(data)
	if err == nil {
		err = validateContext(v)
	}
	return v, err
}
