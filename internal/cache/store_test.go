package cache

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"ctx-cache-compressor/internal/config"
)

type modelFunc func(context.Context, CompressionInput) ([]Summary, error)

func (f modelFunc) Summarize(ctx context.Context, in CompressionInput) ([]Summary, error) {
	return f(ctx, in)
}
func firstSentence(text string) string {
	if i := strings.IndexAny(text, "。.!！?？"); i >= 0 {
		return text[:i]
	}
	return text
}
func shortSummary(_ context.Context, in CompressionInput) ([]Summary, error) {
	out := []Summary{}
	for _, t := range in.Turns {
		out = append(out, Summary{t.ID, firstSentence(t.Prompt), fmt.Sprintf("第%d轮：%s", t.ID, firstSentence(t.Messages[0].Text()))})
	}
	return out, nil
}
func testStore(t testing.TB, model Summarizer, change func(*config.Config)) *Store {
	t.Helper()
	c := config.Default()
	c.Compression.EveryNTurns = 0
	c.Compression.MaxRetries = 0
	if change != nil {
		change(&c)
	}
	a := New(c, model)
	t.Cleanup(a.Close)
	return a
}
func create(t testing.TB, a *Store) string {
	t.Helper()
	out, err := a.Create(CreateRequest{})
	if err != nil {
		t.Fatal(err)
	}
	return out["session_id"].(string)
}
func appendOK(t testing.TB, a *Store, id string, req AppendRequest) map[string]any {
	t.Helper()
	out, err := a.Append(id, req)
	if err != nil {
		t.Fatal(err)
	}
	return out
}
func fetch(t testing.TB, a *Store, id string) map[string]any {
	t.Helper()
	out, err := a.Fetch(id)
	if err != nil {
		t.Fatal(err)
	}
	return out
}
func complete(t testing.TB, a *Store, id string) {
	t.Helper()
	appendOK(t, a, id, AppendRequest{Message: Text("user", strings.Repeat("important historical fact. ", 30))})
	appendOK(t, a, id, AppendRequest{Message: Text("assistant", strings.Repeat("recorded decision. ", 20))})
}
func waitDone(t testing.TB, a *Store, id string) map[string]any {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		out := fetch(t, a, id)
		if !out["is_compressing"].(bool) {
			return out
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("compression did not finish")
	return nil
}
func requireStatus(t testing.TB, err error, status int) {
	t.Helper()
	var f *Fault
	if !errors.As(err, &f) || f.Status != status {
		t.Fatalf("expected %d, got %v", status, err)
	}
}

type fixtureTurn struct {
	ID        int       `json:"id"`
	Prompt    string    `json:"prompt"`
	Variables Variables `json:"variables"`
	User      string    `json:"user"`
	Assistant string    `json:"assistant"`
}

func fixture(t testing.TB) []fixtureTurn {
	t.Helper()
	b, err := os.ReadFile("../../testdata/five-turns.json")
	if err != nil {
		t.Fatal(err)
	}
	var turns []fixtureTurn
	if err = json.Unmarshal(b, &turns); err != nil {
		t.Fatal(err)
	}
	return clone(turns)
}
func seed(t testing.TB, a *Store, id string, turns []fixtureTurn) {
	t.Helper()
	for _, turn := range turns {
		appendOK(t, a, id, AppendRequest{Message: Text("user", turn.User), SystemPrompt: &turn.Prompt, Variables: turn.Variables})
		appendOK(t, a, id, AppendRequest{Message: Text("assistant", turn.Assistant)})
	}
}

func TestFiveTurnsPreserveCorrespondingPromptsAndVariables(t *testing.T) {
	var input CompressionInput
	model := modelFunc(func(ctx context.Context, in CompressionInput) ([]Summary, error) {
		input = in
		return shortSummary(ctx, in)
	})
	a := testStore(t, model, nil)
	id := create(t, a)
	turns := fixture(t)
	seed(t, a, id, turns)
	before := fetch(t, a, id)
	version := before["context_version"]
	raw := before["turns"].([]Turn)
	for i, turn := range raw {
		if turn.Prompt != turns[i].Prompt || !reflect.DeepEqual(turn.Variables, turns[i].Variables) {
			t.Fatalf("turn %d lost prompt/values", i+1)
		}
	}
	if status, _, err := a.Compact(id); err != nil || status != 202 {
		t.Fatalf("compact: %d %v", status, err)
	}
	after := waitDone(t, a, id)
	if after["compressed_turns"] != 3 || len(input.Turns) != 3 {
		t.Fatal("expected three compressed, two retained")
	}
	for i, turn := range input.Turns {
		if turn.Prompt != turns[i].Prompt || turn.Messages[0].Text() != turns[i].User || !reflect.DeepEqual(turn.Variables, turns[i].Variables) {
			t.Fatalf("model did not receive corresponding prompt, variables, messages at %d", i)
		}
	}
	if !reflect.DeepEqual(after["turns"], raw[3:]) {
		t.Fatal("recent turns changed")
	}
	for i, m := range after["compressed_memory"].([]Memory) {
		if m.ID != i+1 || !reflect.DeepEqual(m.Variables, turns[i].Variables) || m.PromptSummary != firstSentence(turns[i].Prompt) {
			t.Fatal("summary provenance lost")
		}
	}
	if after["system_prompt"] != turns[4].Prompt || after["context_version"] != version {
		t.Fatal("compression overwrote live instructions or logical version")
	}
	e := after["last_compression_evaluation"].(*Evaluation)
	if e.OutputBytes >= e.InputBytes || e.AfterTokens >= e.BeforeTokens {
		t.Fatal("not smaller")
	}
	t.Logf("5-turn fixture, deterministic mock: %d → %d region bytes (%.1f%% saved), context tokens estimate %d → %d, worker %.3f ms", e.InputBytes, e.OutputBytes, e.SavedPercent, e.BeforeTokens, e.AfterTokens, e.DurationMS)
}
func TestAppendAndFetchDuringBlockedCompression(t *testing.T) {
	entered := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	model := modelFunc(func(ctx context.Context, in CompressionInput) ([]Summary, error) {
		once.Do(func() { close(entered) })
		select {
		case <-release:
			return shortSummary(ctx, in)
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	})
	a := testStore(t, model, func(c *config.Config) { c.Compression.KeepRecentTurns = 0 })
	id := create(t, a)
	complete(t, a, id)
	_, _, _ = a.Compact(id)
	<-entered
	done := make(chan struct{})
	go func() {
		defer close(done)
		prompt := "New live prompt"
		appendOK(t, a, id, AppendRequest{Message: Text("user", "next turn"), SystemPrompt: &prompt, Variables: Variables{"budget": json.RawMessage("42")}})
		out := fetch(t, a, id)
		if out["pending_message_count"] != 1 || out["system_prompt"] != prompt {
			t.Error("pending or live prompt missing")
		}
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("append/fetch blocked on model")
	}
	before := fetch(t, a, id)
	version := before["context_version"].(string)
	close(release)
	out := waitDone(t, a, id)
	if out["system_prompt"] != "New live prompt" || out["context_version"] != version || len(out["turns"].([]Turn)) != 1 {
		t.Fatal("concurrent append was lost")
	}
	appendOK(t, a, id, AppendRequest{Message: Text("assistant", "done"), ExpectedVersion: &version})
}
func TestCompressionFailurePreservesEverything(t *testing.T) {
	cases := map[string]modelFunc{
		"upstream":       func(context.Context, CompressionInput) ([]Summary, error) { return nil, errors.New("upstream down") },
		"empty":          func(context.Context, CompressionInput) ([]Summary, error) { return nil, nil },
		"wrong id":       func(context.Context, CompressionInput) ([]Summary, error) { return []Summary{{999, "p", "s"}}, nil },
		"missing prompt": func(context.Context, CompressionInput) ([]Summary, error) { return []Summary{{1, "", "s"}}, nil },
		"oversized": func(context.Context, CompressionInput) ([]Summary, error) {
			return []Summary{{1, "p", strings.Repeat("x", 10000)}}, nil
		},
		"timeout": func(ctx context.Context, _ CompressionInput) ([]Summary, error) { <-ctx.Done(); return nil, ctx.Err() },
	}
	for name, model := range cases {
		t.Run(name, func(t *testing.T) {
			a := testStore(t, model, func(c *config.Config) { c.Compression.KeepRecentTurns = 0; c.Compression.LLMTimeoutSeconds = 1 })
			id := create(t, a)
			p := "original prompt"
			appendOK(t, a, id, AppendRequest{Message: Text("system", p)})
			complete(t, a, id)
			before := fetch(t, a, id)
			_, _, _ = a.Compact(id)
			after := waitDone(t, a, id)
			if !reflect.DeepEqual(before["turns"], after["turns"]) || before["system_prompt"] != after["system_prompt"] || after["last_compression_error"] == "" || after["compressed_turns"] != 0 {
				t.Fatal("failed compression changed history")
			}
		})
	}
}
func TestToolBoundaryAndValidation(t *testing.T) {
	a := testStore(t, modelFunc(shortSummary), func(c *config.Config) { c.Compression.KeepRecentTurns = 0 })
	id := create(t, a)
	_, err := a.Append(id, AppendRequest{Message: Text("assistant", "orphan")})
	requireStatus(t, err, 400)
	appendOK(t, a, id, AppendRequest{Message: Text("user", "lookup")})
	call := ToolCall{ID: "c1", Type: "function"}
	call.Function.Name = "lookup"
	call.Function.Arguments = "{}"
	appendOK(t, a, id, AppendRequest{Message: Message{Role: "assistant", ToolCalls: []ToolCall{call}}})
	_, _, err = a.Compact(id)
	requireStatus(t, err, 409)
	_, err = a.Append(id, AppendRequest{Message: Text("assistant", "premature")})
	requireStatus(t, err, 400)
	result := Text("tool", "result")
	result.ToolCallID = "c1"
	result.Name = "wrong"
	_, err = a.Append(id, AppendRequest{Message: result})
	requireStatus(t, err, 400)
	result.Name = "lookup"
	appendOK(t, a, id, AppendRequest{Message: result})
	_, err = a.Append(id, AppendRequest{Message: result})
	requireStatus(t, err, 400)
	appendOK(t, a, id, AppendRequest{Message: Text("assistant", "done")})
	if fetch(t, a, id)["turn_count"] != 1 {
		t.Fatal("tool result completed a turn early")
	}
}
func TestQueueBoundedAndDeletedSessionCannotReceiveOldResult(t *testing.T) {
	entered := make(chan struct{})
	var once sync.Once
	release := make(chan struct{})
	model := modelFunc(func(ctx context.Context, in CompressionInput) ([]Summary, error) {
		once.Do(func() { close(entered) })
		select {
		case <-release:
			return shortSummary(ctx, in)
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	})
	a := testStore(t, model, func(c *config.Config) {
		c.Compression.KeepRecentTurns = 0
		c.Compression.MaxConcurrentJobs = 1
		c.Compression.MaxQueuedJobs = 0
	})
	id := create(t, a)
	complete(t, a, id)
	old := fetch(t, a, id)["context_version"].(string)
	_, _, _ = a.Compact(id)
	<-entered
	second := create(t, a)
	complete(t, a, second)
	_, _, err := a.Compact(second)
	requireStatus(t, err, 503)
	if fetch(t, a, second)["is_compressing"] != false {
		t.Fatal("rejected queue changed state")
	}
	a.Delete(id)
	appendOK(t, a, id, AppendRequest{Message: Text("user", "recreated")})
	_, err = a.Append(id, AppendRequest{Message: Text("assistant", "stale reply"), ExpectedVersion: &old})
	requireStatus(t, err, 409)
	close(release)
	a.Close()
	if fetch(t, a, id)["compressed_turns"] != 0 {
		t.Fatal("old job mutated recreated session")
	}
}
func TestClearAndInheritVariablesExactNumbersAndAtomicLimits(t *testing.T) {
	a := testStore(t, modelFunc(shortSummary), func(c *config.Config) { c.Compression.KeepRecentTurns = 0 })
	id := create(t, a)
	prompt := "first prompt"
	vars := Variables{"large": json.RawMessage("9007199254740993"), "nil": json.RawMessage("null"), "nested": json.RawMessage(`{"v":false}`)}
	appendOK(t, a, id, AppendRequest{Message: Text("user", strings.Repeat("facts ", 100)), SystemPrompt: &prompt, Variables: vars})
	appendOK(t, a, id, AppendRequest{Message: Text("assistant", "saved")})
	appendOK(t, a, id, AppendRequest{Message: Text("user", "inherit")})
	out := fetch(t, a, id)
	if !reflect.DeepEqual(out["turns"].([]Turn)[1].Variables, vars) {
		t.Fatal("omitted variables should inherit")
	}
	appendOK(t, a, id, AppendRequest{Message: Text("assistant", "done")})
	empty := ""
	appendOK(t, a, id, AppendRequest{Message: Text("user", "clear"), SystemPrompt: &empty, Variables: Variables{}})
	appendOK(t, a, id, AppendRequest{Message: Text("assistant", "done")})
	_, _, _ = a.Compact(id)
	out = waitDone(t, a, id)
	mem := out["compressed_memory"].([]Memory)
	if len(mem) != 3 || string(mem[0].Variables["large"]) != "9007199254740993" || len(mem[2].Variables) != 0 || out["system_prompt"] != "" {
		t.Fatal("cleared or exact values lost")
	}
	before := fetch(t, a, id)
	huge := strings.Repeat("x", a.cfg.Server.MaxSessionBytes)
	_, err := a.Append(id, AppendRequest{Message: Text("user", "oversized"), SystemPrompt: &huge})
	requireStatus(t, err, 413)
	after := fetch(t, a, id)
	if before["context_version"] != after["context_version"] || before["system_prompt"] != after["system_prompt"] {
		t.Fatal("rejected write partially applied")
	}
}
func TestAutomaticThresholdAndNoSummaryDrift(t *testing.T) {
	a := testStore(t, modelFunc(shortSummary), func(c *config.Config) { c.Compression.EveryNTurns = 5 })
	id := create(t, a)
	turns := fixture(t)
	seed(t, a, id, turns)
	out := waitDone(t, a, id)
	if out["compressed_turns"] != 3 {
		t.Fatal("automatic threshold not triggered")
	}
	memory := out["compressed_memory"]
	for i := 0; i < 5; i++ {
		complete(t, a, id)
	}
	out = waitDone(t, a, id)
	if out["compressed_turns"] != 8 || !reflect.DeepEqual(out["compressed_memory"].([]Memory)[:3], memory) {
		t.Fatal("previous summaries drifted")
	}
	disabled := false
	created, err := a.Create(CreateRequest{AutoCompress: &disabled})
	if err != nil {
		t.Fatal(err)
	}
	id = created["session_id"].(string)
	seed(t, a, id, turns)
	if fetch(t, a, id)["is_compressing"] != false {
		t.Fatal("fixture auto_compress=false ignored")
	}
}
func TestTTLAndSessionLimit(t *testing.T) {
	a := testStore(t, modelFunc(shortSummary), func(c *config.Config) { c.Server.MaxSessions = 1 })
	id := create(t, a)
	version := fetch(t, a, id)["context_version"].(string)
	_, err := a.Create(CreateRequest{})
	requireStatus(t, err, 503)
	s, _ := a.locked(id, false, false)
	s.accessed = time.Now().Add(-2 * time.Hour)
	s.mu.Unlock()
	_, err = a.Append(id, AppendRequest{Message: Text("user", "late"), ExpectedVersion: &version})
	requireStatus(t, err, 409)
	if len(a.List()) != 0 {
		t.Fatal("expired session retained")
	}
}
func TestHTTPContractAndInvalidJSON(t *testing.T) {
	a := testStore(t, modelFunc(shortSummary), nil)
	handler := a.Handler()
	cases := []struct {
		method, path, body string
		status             int
	}{
		{"GET", "/health", "", 200}, {"GET", "/info", "", 200}, {"POST", "/sessions", "", 200}, {"POST", "/sessions", `{"unexpected":1}`, 400},
		{"POST", "/sessions", `{} {}`, 400}, {"POST", "/sessions/x/messages", `{"role":"user","content":[{"type":"image_url","image_url":"x"}]}`, 400},
		{"POST", "/sessions/x/messages", `{"role":"user","content":"hello","variables":[]}`, 400},
		{"GET", "/sessions/missing/context", "", 404}, {"POST", "/playground/chat", "{}", 404},
		{"POST", "/sessions/x/messages", `{"role":"user","content":"hello","system_prompt":"P","variables":{"x":1}}`, 200},
		{"POST", "/sessions/x/compact", "", 409}, {"POST", "/sessions/x/messages", `{"role":"assistant","content":"done","expected_version":"stale"}`, 409},
		{"POST", "/sessions/x/messages", `{"role":"assistant","content":"done"}`, 200}, {"POST", "/sessions/x/compact", "", 200},
		{"DELETE", "/sessions/x", "", 204},
	}
	for _, tc := range cases {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body)))
		if w.Code != tc.status {
			t.Fatalf("%s %s: got %d %s", tc.method, tc.path, w.Code, w.Body.String())
		}
	}
}
func TestConcurrentSessions(t *testing.T) {
	a := testStore(t, modelFunc(shortSummary), nil)
	var wg sync.WaitGroup
	for i := 0; i < 100; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			id := create(t, a)
			for j := 0; j < 5; j++ {
				complete(t, a, id)
			}
			if fetch(t, a, id)["turn_count"] != 5 {
				t.Error("lost turn")
			}
		}()
	}
	wg.Wait()
}
func BenchmarkFiveTurns(b *testing.B) {
	a := testStore(b, modelFunc(shortSummary), nil)
	turns := fixture(b)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		id := create(b, a)
		seed(b, a, id, turns)
		fetch(b, a, id)
		a.Delete(id)
	}
}
func BenchmarkFetchFiveTurnsHTTP(b *testing.B) {
	a := testStore(b, modelFunc(shortSummary), nil)
	id := create(b, a)
	seed(b, a, id, fixture(b))
	h := a.Handler()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		r := httptest.NewRecorder()
		h.ServeHTTP(r, httptest.NewRequest(http.MethodGet, "/sessions/"+id+"/context", nil))
		if r.Code != 200 {
			b.Fatal(r.Code)
		}
	}
}
