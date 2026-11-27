package contextdiff

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"unicode/utf8"
)

type Operation struct {
	Op     string          `json:"op"`
	Path   string          `json:"path"`
	Value  json.RawMessage `json:"value,omitempty"`
	Start  *int            `json:"start,omitempty"`
	Delete *string         `json:"delete,omitempty"`
	Insert *string         `json:"insert,omitempty"`
}
type Delta struct {
	BaseRevision int         `json:"base_revision"`
	Ops          []Operation `json:"ops"`
}

func pointer(path string) ([]string, error) {
	if !strings.HasPrefix(path, "/") {
		return nil, fmt.Errorf("path must address a context field")
	}
	parts := strings.Split(path[1:], "/")
	for i, p := range parts {
		for j := 0; j < len(p); j++ {
			if p[j] == '~' {
				if j+1 >= len(p) || (p[j+1] != '0' && p[j+1] != '1') {
					return nil, fmt.Errorf("invalid JSON Pointer escape")
				}
				j++
			}
		}
		parts[i] = strings.ReplaceAll(strings.ReplaceAll(p, "~1", "/"), "~0", "~")
	}
	switch parts[0] {
	case "prompt", "messages", "tools", "parameters", "inputs":
	default:
		return nil, fmt.Errorf("unknown context field")
	}
	return parts, nil
}
func arrayIndex(part string, length int, add bool) (int, error) {
	if part == "-" && add {
		return length, nil
	}
	if part == "" || (len(part) > 1 && part[0] == '0') {
		return 0, fmt.Errorf("invalid array index")
	}
	for _, c := range part {
		if c < '0' || c > '9' {
			return 0, fmt.Errorf("invalid array index")
		}
	}
	i, err := strconv.Atoi(part)
	if err != nil || i < 0 || i > length || (!add && i == length) {
		return 0, fmt.Errorf("array index out of bounds")
	}
	return i, nil
}

// Apply always builds a fresh tree; failure cannot mutate the supplied baseline.
func Apply(base json.RawMessage, revision int, delta Delta, maxBytes int) (json.RawMessage, error) {
	if delta.BaseRevision != revision {
		return nil, fmt.Errorf("base_revision mismatch: expected %d", revision)
	}
	if delta.Ops == nil || len(delta.Ops) > MaxOperations {
		return nil, fmt.Errorf("ops must be an array with at most %d entries", MaxOperations)
	}
	root, err := Context(base)
	if err != nil {
		return nil, err
	}
	work := 0
	for i, op := range delta.Ops {
		parts, e := pointer(op.Path)
		if e != nil {
			return nil, fmt.Errorf("operation %d: %w", i, e)
		}
		if len(parts) == 1 && op.Op == "remove" {
			return nil, fmt.Errorf("cannot remove required context field")
		}
		var value any
		switch op.Op {
		case "add", "replace", "test":
			if len(op.Value) == 0 {
				return nil, fmt.Errorf("operation %d needs value", i)
			}
			value, e = Decode(op.Value)
		case "remove":
		case "splice_text":
			if op.Start == nil || op.Delete == nil || op.Insert == nil {
				return nil, fmt.Errorf("splice_text requires start, delete and insert")
			}
			if !utf8.ValidString(*op.Delete) || !utf8.ValidString(*op.Insert) {
				return nil, fmt.Errorf("invalid text UTF-8")
			}
		default:
			return nil, fmt.Errorf("unsupported operation %q", op.Op)
		}
		if e != nil {
			return nil, e
		}
		root, e = applyAt(root, parts, op, value)
		if e != nil {
			return nil, fmt.Errorf("operation %d (%s): %w", i, op.Path, e)
		}
		// Bound intermediate states too, including patches that later remove data.
		size := len(encode(root))
		work += size
		if size > maxBytes {
			return nil, fmt.Errorf("reconstructed context exceeds size limit")
		}
		if work > maxBytes*32 {
			return nil, fmt.Errorf("patch replay work exceeds size limit")
		}
	}
	if err = validateContext(root); err != nil {
		return nil, err
	}
	result := encode(root)
	if len(result) > maxBytes {
		return nil, fmt.Errorf("reconstructed context exceeds size limit")
	}
	return result, nil
}

func applyAt(node any, path []string, op Operation, value any) (any, error) {
	part := path[0]
	switch n := node.(type) {
	case map[string]any:
		old, exists := n[part]
		if len(path) > 1 {
			if !exists {
				return nil, fmt.Errorf("parent does not exist")
			}
			child, err := applyAt(old, path[1:], op, value)
			if err != nil {
				return nil, err
			}
			n[part] = child
			return n, nil
		}
		if op.Op != "add" && !exists {
			return nil, fmt.Errorf("target does not exist")
		}
		if op.Op == "remove" {
			delete(n, part)
			return n, nil
		}
		next, err := applyValue(old, op, value)
		if err != nil {
			return nil, err
		}
		if op.Op != "test" {
			n[part] = next
		}
		return n, nil
	case []any:
		i, err := arrayIndex(part, len(n), len(path) == 1 && op.Op == "add")
		if err != nil {
			return nil, err
		}
		if len(path) > 1 {
			child, err := applyAt(n[i], path[1:], op, value)
			if err != nil {
				return nil, err
			}
			n[i] = child
			return n, nil
		}
		if op.Op == "add" {
			n = append(n, nil)
			copy(n[i+1:], n[i:])
			n[i] = value
			return n, nil
		}
		if op.Op == "remove" {
			return append(n[:i], n[i+1:]...), nil
		}
		next, err := applyValue(n[i], op, value)
		if err != nil {
			return nil, err
		}
		if op.Op != "test" {
			n[i] = next
		}
		return n, nil
	default:
		return nil, fmt.Errorf("parent is not an object or array")
	}
}
func applyValue(old any, op Operation, value any) (any, error) {
	switch op.Op {
	case "test":
		if !equal(old, value) {
			return nil, fmt.Errorf("test failed")
		}
		return old, nil
	case "add", "replace":
		return value, nil
	case "splice_text":
		s, ok := old.(string)
		if !ok {
			return nil, fmt.Errorf("text target must be a string")
		}
		r, del := []rune(s), []rune(*op.Delete)
		start := *op.Start
		// Matching the deleted text catches a wrong baseline even when the offset is in range.
		if start < 0 || start > len(r) || len(del) > len(r)-start || string(r[start:start+len(del)]) != *op.Delete {
			return nil, fmt.Errorf("text precondition does not match")
		}
		return string(r[:start]) + *op.Insert + string(r[start+len(del):]), nil
	}
	return nil, fmt.Errorf("invalid value operation")
}
