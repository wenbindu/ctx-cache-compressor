package contextdiff

import (
	"encoding/json"
	"fmt"
	"strconv"
)

func replacement(path string, v any) Operation {
	return Operation{Op: "replace", Path: path, Value: encode(v)}
}

// Generate uses structural alignment and bounded rune-level LCS. A field replace
// is the fallback when alignment is expensive or a patch would encode larger.
func Generate(before, after json.RawMessage) ([]Operation, error) {
	a, err := Context(before)
	if err != nil {
		return nil, err
	}
	b, err := Context(after)
	if err != nil {
		return nil, err
	}
	// Nested text comparisons share one budget for the entire model input.
	budget := 1_000_000
	ops := []Operation{}
	for _, k := range keys(b.(map[string]any)) {
		ops = append(ops, diffValue(a.(map[string]any)[k], b.(map[string]any)[k], "/"+k, &budget)...)
	}
	if len(ops) > MaxOperations {
		return nil, fmt.Errorf("too many generated operations")
	}
	return ops, nil
}
func diffValue(a, b any, path string, budget *int) []Operation {
	if equal(a, b) {
		return nil
	}
	fallback := []Operation{replacement(path, b)}
	var ops []Operation
	switch x := a.(type) {
	case map[string]any:
		y, ok := b.(map[string]any)
		if !ok {
			return fallback
		}
		for _, k := range keys(x) {
			if _, exists := y[k]; !exists {
				ops = append(ops, Operation{Op: "remove", Path: path + "/" + escape(k)})
			}
		}
		for _, k := range keys(y) {
			if v, exists := x[k]; exists {
				ops = append(ops, diffValue(v, y[k], path+"/"+escape(k), budget)...)
			} else {
				ops = append(ops, Operation{Op: "add", Path: path + "/" + escape(k), Value: encode(y[k])})
			}
		}
	case []any:
		y, ok := b.([]any)
		if !ok {
			return fallback
		}
		p := 0
		for p < len(x) && p < len(y) && equal(x[p], y[p]) {
			p++
		}
		s := 0
		for s < len(x)-p && s < len(y)-p && equal(x[len(x)-1-s], y[len(y)-1-s]) {
			s++
		}
		oldN, newN := len(x)-p-s, len(y)-p-s
		if oldN == newN {
			for i := 0; i < oldN; i++ {
				ops = append(ops, diffValue(x[p+i], y[p+i], path+"/"+strconv.Itoa(p+i), budget)...)
			}
		} else {
			// Remove from the end so earlier array indices do not shift during replay.
			for i := p + oldN - 1; i >= p; i-- {
				ops = append(ops, Operation{Op: "remove", Path: path + "/" + strconv.Itoa(i)})
			}
			for i := 0; i < newN; i++ {
				idx := strconv.Itoa(p + i)
				if s == 0 {
					idx = "-"
				}
				ops = append(ops, Operation{Op: "add", Path: path + "/" + idx, Value: encode(y[p+i])})
			}
		}
	case string:
		y, ok := b.(string)
		if !ok {
			return fallback
		}
		ops = textEdits(x, y, path, budget)
	default:
		return fallback
	}
	// More granular edits are useful only when their JSON is smaller than a replacement.
	if len(ops) > MaxOperations || len(encode(ops)) >= len(encode(fallback)) {
		return fallback
	}
	return ops
}

func textEdits(a, b, path string, budget *int) []Operation {
	// Patch offsets count Unicode code points, not UTF-8 bytes or JavaScript UTF-16 units.
	x, y := []rune(a), []rune(b)
	p := 0
	for p < len(x) && p < len(y) && x[p] == y[p] {
		p++
	}
	s := 0
	for s < len(x)-p && s < len(y)-p && x[len(x)-1-s] == y[len(y)-1-s] {
		s++
	}
	x, y = x[p:len(x)-s], y[p:len(y)-s]
	splice := func(start int, del, ins string) Operation {
		return Operation{Op: "splice_text", Path: path, Start: &start, Delete: &del, Insert: &ins}
	}
	cost := (len(x) + 1) * (len(y) + 1)
	if cost > 65536 || cost > *budget {
		// Large changes use one splice instead of allocating a quadratic LCS table.
		return []Operation{splice(p, string(x), string(y))}
	}
	*budget -= cost
	width := len(y) + 1
	dp := make([]int, cost)
	// dp[i,j] is the LCS length of x[i:] and y[j:] after trimming unchanged edges.
	for i := len(x) - 1; i >= 0; i-- {
		for j := len(y) - 1; j >= 0; j-- {
			if x[i] == y[j] {
				dp[i*width+j] = 1 + dp[(i+1)*width+j+1]
			} else {
				dp[i*width+j] = max(dp[(i+1)*width+j], dp[i*width+j+1])
			}
		}
	}
	ops := []Operation{}
	i, j := 0, 0
	for i < len(x) || j < len(y) {
		if i < len(x) && j < len(y) && x[i] == y[j] {
			i++
			j++
			continue
		}
		start, begin := i, j
		for i < len(x) || j < len(y) {
			if i < len(x) && j < len(y) && x[i] == y[j] {
				break
			}
			if i < len(x) && (j == len(y) || dp[(i+1)*width+j] >= dp[i*width+j+1]) {
				i++
			} else {
				j++
			}
		}
		ops = append(ops, splice(p+start, string(x[start:i]), string(y[begin:j])))
	}
	// Offsets refer to the old text. Apply rightmost edits first to keep them valid.
	for l, r := 0, len(ops)-1; l < r; l, r = l+1, r-1 {
		ops[l], ops[r] = ops[r], ops[l]
	}
	return ops
}
