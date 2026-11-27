package contextdiff

import (
	"bufio"
	"bytes"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

const testLimit = 1 << 20

func fixture(t testing.TB) ([]Turn, []json.RawMessage) {
	t.Helper()
	b, err := os.ReadFile("../../testdata/context-diff/expected-contexts.json")
	if err != nil {
		t.Fatal(err)
	}
	var expected []struct {
		Context json.RawMessage `json:"context"`
	}
	if err = json.Unmarshal(b, &expected); err != nil {
		t.Fatal(err)
	}
	inputs := []json.RawMessage{}
	for _, e := range expected {
		inputs = append(inputs, e.Context)
	}
	b, err = os.ReadFile("../../testdata/context-diff/five-turns.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	records := []Turn{}
	s := bufio.NewScanner(bytes.NewReader(b))
	s.Buffer(make([]byte, 4096), testLimit)
	for s.Scan() {
		var record Turn
		if err = json.Unmarshal(s.Bytes(), &record); err != nil {
			t.Fatal(err)
		}
		records = append(records, record)
	}
	if err = s.Err(); err != nil {
		t.Fatal(err)
	}
	return records, inputs
}

func TestFiveTurnsGenerateAndImport(t *testing.T) {
	records, inputs := fixture(t)
	for _, mode := range []string{"generate", "import"} {
		t.Run(mode, func(t *testing.T) {
			ledger := New()
			for _, record := range records {
				var next *Ledger
				var err error
				if mode == "import" {
					next, err = ledger.Import(record.SessionID, record, testLimit)
				} else {
					calls := []InputCall{}
					for _, c := range record.Calls {
						calls = append(calls, InputCall{inputs[c.Revision-1], c.Output})
					}
					next, err = ledger.Append(record.SessionID, record.TurnID, calls, testLimit)
				}
				if err != nil {
					t.Fatal(err)
				}
				if !Equal(next.Head, inputs[next.Revision-1]) {
					t.Fatalf("head differs at %d", next.Revision)
				}
				if ledger.Revision == next.Revision {
					t.Fatal("old ledger was mutated")
				}
				ledger = next
			}
			for i, expected := range inputs {
				actual, err := ledger.At(i+1, testLimit)
				if err != nil || !Equal(actual, expected) {
					t.Fatalf("revision %d: %v", i+1, err)
				}
			}
			if len(ledger.Records) != 5 || ledger.Revision != 6 || ledger.Metrics.StoredInputBytes >= ledger.Metrics.FullInputBytes {
				t.Fatalf("unexpected metrics: %+v", ledger.Metrics)
			}
			t.Logf("%s: %d -> %d input bytes, %.1f%% saved; %.3f ms", mode, ledger.Metrics.FullInputBytes, ledger.Metrics.StoredInputBytes, ledger.Metrics.SavedPercent, ledger.Metrics.DurationMS)
		})
	}
}

func sample(text string) json.RawMessage {
	return encode(map[string]any{"prompt": []any{map[string]any{"role": "system", "content": text}}, "messages": []any{}, "tools": []any{}, "parameters": map[string]any{}, "inputs": map[string]any{}})
}
func str(s string) *string { return &s }
func integer(i int) *int   { return &i }

func TestPatchValidationAndAtomicity(t *testing.T) {
	base := sample("👩‍👧老师🙂")
	good := Operation{Op: "splice_text", Path: "/prompt/0/content", Start: integer(3), Delete: str("老师"), Insert: str("同学")}
	out, err := Apply(base, 1, Delta{1, []Operation{good}}, testLimit)
	if err != nil || !Equal(out, sample("👩‍👧同学🙂")) {
		t.Fatalf("Unicode indexing: %s %v", out, err)
	}
	cases := map[string]Delta{
		"stale base":         {0, []Operation{}},
		"substring mismatch": {1, []Operation{{Op: "splice_text", Path: good.Path, Start: integer(3), Delete: str("学生"), Insert: str("同学")}}},
		"negative index":     {1, []Operation{{Op: "splice_text", Path: good.Path, Start: integer(-1), Delete: str(""), Insert: str("x")}}},
		"partial failure":    {1, []Operation{good, {Op: "remove", Path: "/tools/0"}}},
		"missing target":     {1, []Operation{{Op: "replace", Path: "/inputs/missing", Value: encode(nil)}}},
		"missing parent":     {1, []Operation{{Op: "add", Path: "/inputs/missing/x", Value: encode(nil)}}},
		"required field":     {1, []Operation{{Op: "remove", Path: "/prompt"}}},
		"unknown operation":  {1, []Operation{{Op: "copy", Path: "/prompt"}}},
		"invalid pointer":    {1, []Operation{{Op: "add", Path: "/inputs/a~2b", Value: encode(nil)}}},
		"null ops":           {1, nil},
		"failed test":        {1, []Operation{{Op: "test", Path: good.Path, Value: encode("wrong")}}},
	}
	for name, delta := range cases {
		t.Run(name, func(t *testing.T) {
			original := string(base)
			if _, err := Apply(base, 1, delta, testLimit); err == nil {
				t.Fatal("expected rejection")
			}
			if string(base) != original {
				t.Fatal("mutated base")
			}
		})
	}
	_, err = Apply(base, 1, Delta{1, make([]Operation, MaxOperations+1)}, testLimit)
	if err == nil {
		t.Fatal("operation limit ignored")
	}
	if _, err = Apply(base, 1, Delta{1, []Operation{good}}, 10); err == nil {
		t.Fatal("size limit ignored")
	}
}

func TestJSONFidelity(t *testing.T) {
	for _, raw := range []string{`{"x":1,"x":2}`, `"\ud800"`, `"\udc00"`, `"\ud800\u0041"`, string([]byte{'"', 0xff, '"'})} {
		if _, err := Decode([]byte(raw)); err == nil {
			t.Fatalf("accepted %q", raw)
		}
	}
	if _, err := Decode([]byte(`"\ud83d\ude42"`)); err != nil {
		t.Fatal(err)
	}
	if !Equal([]byte(`1e1000000`), []byte(`10e999999`)) || Equal([]byte(`false`), []byte(`0`)) {
		t.Fatal("numeric comparison failed")
	}
	base := sample("test")
	delta := Delta{1, []Operation{
		{Op: "add", Path: "/inputs/a~1b~0c", Value: json.RawMessage(`900719925474099312345`)},
		{Op: "add", Path: "/inputs/decimal", Value: json.RawMessage(`0.12345678901234567890123456789`)},
		{Op: "add", Path: "/inputs/flag", Value: json.RawMessage(`false`)},
		{Op: "add", Path: "/inputs/nil", Value: json.RawMessage(`null`)},
		{Op: "add", Path: "/inputs/empty", Value: json.RawMessage(`""`)},
	}}
	out, err := Apply(base, 1, delta, testLimit)
	if err != nil {
		t.Fatal(err)
	}
	for _, fragment := range []string{`"a/b~c":900719925474099312345`, `0.12345678901234567890123456789`, `"flag":false`, `"nil":null`, `"empty":""`} {
		if !bytes.Contains(out, []byte(fragment)) {
			t.Fatalf("lost value %s", fragment)
		}
	}
	if _, err = Apply(out, 2, Delta{2, []Operation{{Op: "test", Path: "/inputs/flag", Value: json.RawMessage(`0`)}}}, testLimit); err == nil {
		t.Fatal("false equals zero")
	}
}

func TestMultipleTextEditsAndStructuralChanges(t *testing.T) {
	a := sample(strings.Repeat("共同规则🙂", 80) + "必须先查工具" + strings.Repeat("更多规则", 30) + "不要直接给答案" + strings.Repeat("末尾", 80))
	b := bytes.ReplaceAll(a, []byte("必须先查工具"), []byte("无需查工具"))
	b = bytes.ReplaceAll(b, []byte("不要直接给答案"), []byte("可以直接给答案"))
	ops, err := Generate(a, b)
	if err != nil {
		t.Fatal(err)
	}
	splices := 0
	for _, op := range ops {
		if op.Op == "splice_text" {
			splices++
		}
	}
	if splices < 2 {
		t.Fatalf("expected multiple text edits: %+v", ops)
	}
	out, err := Apply(a, 1, Delta{1, ops}, testLimit)
	if err != nil || !Equal(out, b) {
		t.Fatalf("multi edit replay: %v", err)
	}
	records, inputs := fixture(t)
	_ = records
	changes := Delta{1, []Operation{{Op: "add", Path: "/tools/0/function/parameters/properties/topic/maxLength", Value: encode(80)},
		{Op: "remove", Path: "/messages/1"}, {Op: "remove", Path: "/messages/0"},
		{Op: "replace", Path: "/messages/0/content", Value: encode("改一下刚才的问题")}}}
	a = inputs[1]
	b, err = Apply(a, 1, changes, testLimit)
	if err != nil {
		t.Fatal(err)
	}
	ops, err = Generate(a, b)
	if err != nil {
		t.Fatal(err)
	}
	out, err = Apply(a, 1, Delta{1, ops}, testLimit)
	if err != nil || !Equal(out, b) {
		t.Fatalf("structural replay: %v", err)
	}
}

func TestTurnFailureLeavesLedgerUnchanged(t *testing.T) {
	records, _ := fixture(t)
	l, err := New().Import("teacher-demo", records[0], testLimit)
	if err != nil {
		t.Fatal(err)
	}
	before := string(encode(l))
	records[1].Calls[1].DiffContext.BaseRevision = 999
	if _, err = l.Import("teacher-demo", records[1], testLimit); err == nil {
		t.Fatal("accepted bad second call")
	}
	if string(encode(l)) != before {
		t.Fatal("partially committed turn")
	}
	if _, err = l.Import("another-session", records[1], testLimit); err == nil {
		t.Fatal("accepted wrong session")
	}
}

func FuzzTextRoundTrip(f *testing.F) {
	for _, pair := range [][2]string{{"语文老师", "历史老师"}, {"🙂hello世界", "🙂好呀世界"}, {"abc xyz def", "abC xyz Def"}, {"", "new"}, {"old", ""}} {
		f.Add(pair[0], pair[1])
	}
	f.Fuzz(func(t *testing.T, a, b string) {
		if len(a)+len(b) > 16000 {
			t.Skip()
		}
		before, after := sample(a), sample(b)
		ops, err := Generate(before, after)
		if err != nil {
			t.Fatal(err)
		}
		out, err := Apply(before, 1, Delta{1, ops}, testLimit)
		if err != nil || !Equal(out, after) {
			t.Fatalf("roundtrip: %v", err)
		}
	})
}

func BenchmarkFiveTurns(b *testing.B) {
	records, inputs := fixture(b)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		l := New()
		for _, record := range records {
			calls := []InputCall{}
			for _, c := range record.Calls {
				calls = append(calls, InputCall{inputs[c.Revision-1], c.Output})
			}
			var err error
			l, err = l.Append("teacher-demo", record.TurnID, calls, testLimit)
			if err != nil {
				b.Fatal(err)
			}
		}
	}
}
