package cache

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"ctx-cache-compressor/internal/contextdiff"
)

func contextInput(text string) contextdiff.InputCall {
	return contextdiff.InputCall{Context: encoded(map[string]any{"prompt": []map[string]string{{"role": "system", "content": text}}, "messages": []Message{Text("user", "你好呀")}, "tools": []any{}, "parameters": map[string]any{}, "inputs": map[string]any{"age": 8}}), Output: contextdiff.Output{Messages: []json.RawMessage{encoded(Text("assistant", "你好～"))}}}
}
func TestContextDiffConcurrentCommitAndLifecycle(t *testing.T) {
	a := testStore(t, modelFunc(shortSummary), nil)
	created, err := a.Create(CreateRequest{Mode: "context-diff"})
	if err != nil {
		t.Fatal(err)
	}
	id := created["session_id"].(string)
	version := created["context_version"].(string)
	req := ContextTurnRequest{ExpectedVersion: version, Completed: true, TurnID: 1, Calls: []contextdiff.InputCall{contextInput("语文老师")}}
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); _, err := a.AppendContextTurn(id, req); results <- err }()
	}
	wg.Wait()
	close(results)
	success := 0
	for err := range results {
		if err == nil {
			success++
		} else {
			requireStatus(t, err, 409)
		}
	}
	if success != 1 {
		t.Fatal("expected one successful commit")
	}
	view, err := a.ContextTurns(id)
	if err != nil {
		t.Fatal(err)
	}
	if view["revision"] != 1 {
		t.Fatal("incorrect revision")
	}
	version = view["context_version"].(string)
	_, err = a.Append(id, AppendRequest{Message: Text("user", "wrong mode")})
	requireStatus(t, err, 409)
	_, _, err = a.Compact(id)
	requireStatus(t, err, 409)
	_, err = a.AppendContextTurn(id, ContextTurnRequest{ExpectedVersion: version, TurnID: 2, Calls: []contextdiff.InputCall{contextInput("历史老师")}})
	requireStatus(t, err, 400)
	if fetch(t, a, id)["context_version"] != version {
		t.Fatal("failed write changed version")
	}
	a.Delete(id)
	_, err = a.AppendContextTurn(id, req)
	requireStatus(t, err, 409)
}

func TestContextDiffHTTPValidation(t *testing.T) {
	a := testStore(t, modelFunc(shortSummary), nil)
	handler := a.Handler()
	request := func(method, path, body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(body)))
		return w
	}
	created := request("POST", "/sessions", `{"mode":"context-diff"}`)
	if created.Code != 200 {
		t.Fatal(created.Body.String())
	}
	var session map[string]any
	if err := json.Unmarshal(created.Body.Bytes(), &session); err != nil {
		t.Fatal(err)
	}
	id := session["session_id"].(string)
	path := "/sessions/" + id + "/context-turns"
	base := ContextTurnRequest{ExpectedVersion: session["context_version"].(string), Completed: true, TurnID: 1, Calls: []contextdiff.InputCall{contextInput("你是语文老师。")}}
	for _, bad := range []string{`{"expected_version":"a","expected_version":"b"}`, `{"calls":[{"context":{"bad":"\ud800"}}]}`, `{"unexpected":true}`} {
		w := request("POST", path, bad)
		if w.Code != 400 {
			t.Fatalf("bad body %d", w.Code)
		}
	}
	w := request("POST", path, string(encoded(base)))
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	if request("POST", path, string(encoded(base))).Code != 409 {
		t.Fatal("stale write accepted")
	}
	for _, url := range []string{path, "/sessions/" + id + "/context", "/sessions/" + id + "/context-revisions/1"} {
		if w = request("GET", url, ""); w.Code != 200 {
			t.Fatal(w.Body.String())
		}
	}
	if request("GET", "/sessions/"+id+"/context-revisions/2", "").Code != 404 {
		t.Fatal("missing revision accepted")
	}
}
