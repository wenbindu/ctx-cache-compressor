package provider

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"ctx-cache-compressor/internal/cache"
	"ctx-cache-compressor/internal/config"
)

func TestMain(m *testing.M) {
	// service.sh may load .env.local before invoking tests. Never let those values
	// redirect a mock request to the real model.
	for _, item := range os.Environ() {
		name := strings.SplitN(item, "=", 2)[0]
		if strings.HasPrefix(name, "COMPRESSION_") {
			_ = os.Unsetenv(name)
		}
	}
	os.Exit(m.Run())
}

func TestProtocolsAndStructuredResponse(t *testing.T) {
	for _, adapter := range []string{"openai", "anthropic"} {
		t.Run(adapter, func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if (adapter == "openai" && r.URL.Path != "/v1/chat/completions") || (adapter == "anthropic" && r.URL.Path != "/v1/messages") {
					t.Error(r.URL.Path)
				}
				var body map[string]json.RawMessage
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				if !strings.Contains(string(body["messages"]), "turn-specific prompt") || !strings.Contains(string(body["messages"]), "9007199254740993") {
					t.Error("prompt/values missing in request")
				}
				summary := `{"turns":[{"id":1,"prompt_summary":"brief prompt","summary":"decision"}]}`
				if adapter == "openai" {
					if r.Header.Get("Authorization") != "Bearer test-secret" {
						t.Error("missing auth")
					}
					_ = json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"finish_reason": "stop", "message": map[string]any{"content": summary}}}})
				} else {
					if r.Header.Get("x-api-key") != "test-secret" {
						t.Error("missing auth")
					}
					_ = json.NewEncoder(w).Encode(map[string]any{"stop_reason": "end_turn", "content": []any{map[string]any{"type": "text", "text": summary}}})
				}
			}))
			defer upstream.Close()
			t.Setenv("TEST_COMPRESSION_KEY", "test-secret")
			profile := Profile{Adapter: adapter, BaseURL: upstream.URL + "/v1", CredentialEnv: "TEST_COMPRESSION_KEY", Options: Options{Model: "mock", MaxOutputTokens: 100}}
			path := filepath.Join(t.TempDir(), "profile.json")
			writeProfile(t, path, profile)
			cfg := config.Default()
			cfg.Compression.ProviderFile = path
			client, err := New(cfg)
			if err != nil {
				t.Fatal(err)
			}
			out, err := client.Summarize(context.Background(), cache.CompressionInput{Turns: []cache.Turn{{ID: 1, Prompt: "turn-specific prompt", Variables: cache.Variables{"value": json.RawMessage("9007199254740993")}}}})
			if err != nil || len(out) != 1 || out[0].ID != 1 {
				t.Fatalf("%v %v", out, err)
			}
		})
	}
}
func writeProfile(t *testing.T, path string, p Profile) {
	t.Helper()
	b, _ := json.Marshal(p)
	if err := os.WriteFile(path, b, 0600); err != nil {
		t.Fatal(err)
	}
}
func TestRejectTruncatedMalformedOversizedAndRedirect(t *testing.T) {
	for name, payload := range map[string]string{
		"truncated":    `{"choices":[{"finish_reason":"length","message":{"content":"{}"}}]}`,
		"malformed":    "not json",
		"unstructured": `{"choices":[{"finish_reason":"stop","message":{"content":"plain summary"}}]}`,
		"extra fields": `{"choices":[{"finish_reason":"stop","message":{"content":"{\"turns\":[],\"extra\":1}"}}]}`,
		"oversized":    strings.Repeat("x", (2<<20)+1),
		"redirect":     "redirect",
	} {
		t.Run(name, func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if payload == "redirect" {
					w.Header().Set("Location", "https://example.invalid")
					w.WriteHeader(302)
					return
				}
				_, _ = w.Write([]byte(payload))
			}))
			defer upstream.Close()
			cfg := config.Default()
			cfg.LLM.BaseURL = upstream.URL
			c, err := New(cfg)
			if err != nil {
				t.Fatal(err)
			}
			if _, err = c.Summarize(context.Background(), cache.CompressionInput{}); err == nil {
				t.Fatal("accepted invalid response")
			}
		})
	}
}
func TestReloadAndNoCredentialFallback(t *testing.T) {
	path := filepath.Join(t.TempDir(), "profile.json")
	profile := Profile{Adapter: "openai", BaseURL: "https://example.invalid", CredentialEnv: "MISSING_TEST_KEY", Options: Options{Model: "first", MaxOutputTokens: 100}}
	writeProfile(t, path, profile)
	cfg := config.Default()
	cfg.Compression.ProviderFile = path
	cfg.LLM.APIKey = "legacy-must-not-be-used"
	c, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("MISSING_TEST_KEY", "")
	if _, err = c.Summarize(context.Background(), cache.CompressionInput{}); err == nil || !strings.Contains(err.Error(), "credential") {
		t.Fatal("borrowed legacy credential")
	}
	profile.Options.Model = "second"
	writeProfile(t, path, profile)
	if c.profile().Options.Model != "second" {
		t.Fatal("did not reload")
	}
	_ = os.WriteFile(path, []byte("invalid"), 0600)
	if c.profile().Options.Model != "second" {
		t.Fatal("lost valid profile")
	}
	profile.Adapter = "custom.lua"
	writeProfile(t, path, profile)
	if _, err = New(cfg); err == nil {
		t.Fatal("silently accepted unsupported Lua")
	}
}
func TestTimeoutAndRetryClassification(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(250 * time.Millisecond):
		}
	}))
	defer upstream.Close()
	cfg := config.Default()
	cfg.LLM.BaseURL = upstream.URL
	c, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if _, err = c.Summarize(ctx, cache.CompressionInput{}); err == nil {
		t.Fatal("timeout ignored")
	}
	if !(upstreamError{401}).Permanent() || (upstreamError{429}).Permanent() || (upstreamError{503}).Permanent() {
		t.Fatal("retry classification")
	}
}

func TestEnvironmentOverridesProfileAndLegacyOnTheWire(t *testing.T) {
	for _, withProfile := range []bool{false, true} {
		t.Run(map[bool]string{false: "legacy", true: "profile"}[withProfile], func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/env/chat/completions" || r.Header.Get("Authorization") != "Bearer env-test-key" {
					t.Error("environment endpoint, adapter or credential not used")
				}
				var body map[string]any
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
					return
				}
				if body["model"] != "env-compressor" || body["max_tokens"] != float64(64) || body["temperature"] != float64(0) {
					t.Error("environment generation settings not used")
				}
				_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"stop","message":{"content":"{\"turns\":[]}"}}]}`))
			}))
			defer upstream.Close()
			for k, v := range map[string]string{"COMPRESSION_ADAPTER": "openai", "COMPRESSION_BASE_URL": upstream.URL + "/env", "COMPRESSION_MODEL": "env-compressor", "COMPRESSION_MAX_TOKENS": "64", "COMPRESSION_TEMPERATURE": "0", "COMPRESSION_API_KEY": "env-test-key"} {
				t.Setenv(k, v)
			}
			cfg := config.Default()
			cfg.LLM.APIKey, cfg.LLM.BaseURL, cfg.LLM.Model = "old-inline-key", "https://example.invalid", "old-model"
			if withProfile {
				cfg.Compression.ProviderFile = filepath.Join(t.TempDir(), "provider.json")
				writeProfile(t, cfg.Compression.ProviderFile, Profile{Adapter: "anthropic", BaseURL: "https://example.invalid", CredentialFile: "missing-key-file", Options: Options{Model: "file-model", MaxOutputTokens: 100, Temperature: 1}})
			}
			c, err := New(cfg)
			if err != nil {
				t.Fatal(err)
			}
			if _, err = c.Summarize(context.Background(), cache.CompressionInput{}); err != nil {
				t.Fatal(err)
			}
			if withProfile {
				writeProfile(t, cfg.Compression.ProviderFile, Profile{Adapter: "anthropic", BaseURL: "https://example.invalid", Options: Options{Model: "reloaded-file-model", MaxOutputTokens: 100}})
				if c.profile().Options.Model != "env-compressor" {
					t.Fatal("profile reload discarded environment override")
				}
			}
		})
	}
}

func TestInvalidEnvironmentRejectedAndEmptyValuesInherit(t *testing.T) {
	for name, values := range map[string][]string{
		"COMPRESSION_BASE_URL": {"not-a-url", "https://user:password@example.invalid"},
		"COMPRESSION_ADAPTER":  {"invalid"}, "COMPRESSION_MAX_TOKENS": {"-1", "1.5", "abc"},
		"COMPRESSION_TEMPERATURE": {"NaN", "Inf", "-1", "3", "abc"},
	} {
		for _, value := range values {
			t.Run(name+"/"+value, func(t *testing.T) {
				t.Setenv(name, value)
				if _, err := New(config.Default()); err == nil {
					t.Fatal("accepted invalid environment")
				}
			})
		}
	}
	t.Setenv("COMPRESSION_MODEL", " ")
	t.Setenv("COMPRESSION_BASE_URL", "")
	c, err := New(config.Default())
	if err != nil {
		t.Fatal(err)
	}
	if c.profile().Options.Model != config.Default().LLM.Model {
		t.Fatal("empty environment should retain base configuration")
	}
}
