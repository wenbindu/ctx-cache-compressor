package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoadingAndOverrides(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.toml")
	if err := os.WriteFile(path, []byte("[server]\nport=8013\n[compression]\nprovider_file='profiles/compress.json'\nevery_n_turns=0\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CTX_CACHE_COMPRESSOR__SERVER__PORT", "8014")
	c, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if c.Server.Port != 8014 || c.Compression.EveryNTurns != 0 || c.Compression.ProviderFile != filepath.Join(dir, "profiles/compress.json") {
		t.Fatal("config precedence or path resolution")
	}
	t.Setenv("CTX_CACHE_COMPRESSOR__COMPRESSION__MAX_QUEUED_JOBS", "-1")
	if _, err = Load(path); err == nil {
		t.Fatal("accepted invalid limits")
	}
}
func TestExplicitMissingConfigAndInvalidEnv(t *testing.T) {
	if _, err := Load(filepath.Join(t.TempDir(), "absent")); err == nil {
		t.Fatal("missing explicit config accepted")
	}
	t.Setenv("CTX_CACHE_COMPRESSOR__SERVER__PORT", "no")
	if _, err := Load(""); err == nil {
		t.Fatal("invalid env accepted")
	}
}

func TestCompressionEnvironmentKeyOverridesLegacyInlineKey(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.toml")
	if err := os.WriteFile(path, []byte("[llm]\napi_key='old-inline-key'\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("COMPRESSION_API_KEY", "new-env-key")
	c, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if c.LLM.APIKey != "new-env-key" {
		t.Fatal("legacy inline key took precedence")
	}
}
