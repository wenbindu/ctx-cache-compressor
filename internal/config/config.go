package config

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"

	"github.com/pelletier/go-toml/v2"
)

type Config struct {
	Server          Server      `json:"server" toml:"server"`
	Compression     Compression `json:"compression" toml:"compression"`
	LLM             LLM         `json:"llm" toml:"llm"`
	TokenEstimation struct {
		CharsPerToken int `json:"chars_per_token" toml:"chars_per_token"`
	} `json:"token_estimation" toml:"token_estimation"`
}
type Server struct {
	Host                          string `json:"host" toml:"host"`
	Port                          int    `json:"port" toml:"port"`
	MaxSessions                   int    `json:"max_sessions" toml:"max_sessions"`
	SessionTTLSeconds             int    `json:"session_ttl_seconds" toml:"session_ttl_seconds"`
	SessionCleanupIntervalSeconds int    `json:"session_cleanup_interval_seconds" toml:"session_cleanup_interval_seconds"`
	MaxSessionBytes               int    `json:"max_session_bytes" toml:"max_session_bytes"`
	PermissiveCORS                bool   `json:"permissive_cors" toml:"permissive_cors"`
}
type Compression struct {
	ProviderFile      string `json:"provider_file" toml:"provider_file"`
	EveryNTurns       int    `json:"every_n_turns" toml:"every_n_turns"`
	KeepRecentTurns   int    `json:"keep_recent_turns" toml:"keep_recent_turns"`
	MaxConcurrentJobs int    `json:"max_concurrent_jobs" toml:"max_concurrent_jobs"`
	MaxQueuedJobs     int    `json:"max_queued_jobs" toml:"max_queued_jobs"`
	LLMTimeoutSeconds int    `json:"llm_timeout_seconds" toml:"llm_timeout_seconds"`
	MaxRetries        int    `json:"max_retries" toml:"max_retries"`
}
type LLM struct {
	BaseURL     string  `json:"base_url" toml:"base_url"`
	APIKey      string  `json:"api_key" toml:"api_key"`
	Model       string  `json:"model" toml:"model"`
	MaxTokens   int     `json:"max_tokens" toml:"max_tokens"`
	Temperature float64 `json:"temperature" toml:"temperature"`
}

func Default() Config {
	c := Config{Server: Server{"127.0.0.1", 8013, 10000, 3600, 60, 1 << 20, false}, Compression: Compression{EveryNTurns: 5, KeepRecentTurns: 2, MaxConcurrentJobs: 4, MaxQueuedJobs: 32, LLMTimeoutSeconds: 30, MaxRetries: 1}, LLM: LLM{BaseURL: "https://api.deepseek.com", Model: "deepseek-v4-flash", MaxTokens: 2048, Temperature: 0.2}}
	c.TokenEstimation.CharsPerToken = 3
	return c
}

// Load applies defaults, a config file, then CTX_CACHE_COMPRESSOR__* overrides.
// service.sh loads .env.local; the provider package handles COMPRESSION_* model options.
func Load(path string) (Config, error) {
	c := Default()
	if path == "" {
		path = os.Getenv("CTX_CACHE_COMPRESSOR_CONFIG_FILE")
	}
	explicit := path != ""
	if path == "" {
		path = "config.toml"
	}
	data, err := os.ReadFile(path)
	// The implicit config.toml is optional, but a caller-selected file must exist.
	if err != nil && (explicit || !os.IsNotExist(err)) {
		return c, err
	}
	if err == nil {
		if filepath.Ext(path) == ".json" {
			err = json.Unmarshal(data, &c)
		} else {
			err = toml.Unmarshal(data, &c)
		}
		if err != nil {
			return c, err
		}
	}
	if err = environment(reflect.ValueOf(&c).Elem(), "CTX_CACHE_COMPRESSOR"); err != nil {
		return c, err
	}
	if c.Compression.ProviderFile != "" && !filepath.IsAbs(c.Compression.ProviderFile) {
		c.Compression.ProviderFile = filepath.Join(filepath.Dir(path), c.Compression.ProviderFile)
	}
	if key := strings.TrimSpace(os.Getenv("COMPRESSION_API_KEY")); key != "" {
		c.LLM.APIKey = key
	} else if c.LLM.APIKey == "" {
		c.LLM.APIKey = os.Getenv("OPENAI_API_KEY")
	}
	return c, c.Validate()
}
func (c Config) Validate() error {
	if c.Server.Host == "" || c.Server.Port < 0 || c.Server.Port > 65535 || c.Server.MaxSessions < 1 || c.Server.MaxSessionBytes < 1 || c.Server.SessionTTLSeconds < 1 || c.Server.SessionTTLSeconds > 31536000 || c.Server.SessionCleanupIntervalSeconds < 1 || c.Server.SessionCleanupIntervalSeconds > 86400 || c.Compression.EveryNTurns < 0 || c.Compression.KeepRecentTurns < 0 || c.Compression.MaxConcurrentJobs < 1 || c.Compression.MaxConcurrentJobs > 1024 || c.Compression.MaxQueuedJobs < 0 || c.Compression.MaxQueuedJobs > 100000 || c.Compression.LLMTimeoutSeconds < 1 || c.Compression.LLMTimeoutSeconds > 3600 || c.Compression.MaxRetries < 0 || c.Compression.MaxRetries > 10 || c.TokenEstimation.CharsPerToken < 1 {
		return fmt.Errorf("invalid server, compression, or token estimation limits")
	}
	return nil
}
func environment(v reflect.Value, prefix string) error {
	for i := 0; i < v.NumField(); i++ {
		f := v.Field(i)
		key := prefix + "__" + strings.ToUpper(v.Type().Field(i).Tag.Get("json"))
		if f.Kind() == reflect.Struct {
			if err := environment(f, key); err != nil {
				return err
			}
			continue
		}
		raw, ok := os.LookupEnv(key)
		if !ok {
			continue
		}
		var err error
		switch f.Kind() {
		case reflect.String:
			f.SetString(raw)
		case reflect.Int:
			var n int64
			n, err = strconv.ParseInt(raw, 10, 64)
			if err == nil {
				f.SetInt(n)
			}
		case reflect.Float64:
			var n float64
			n, err = strconv.ParseFloat(raw, 64)
			if err == nil {
				f.SetFloat(n)
			}
		case reflect.Bool:
			var b bool
			b, err = strconv.ParseBool(raw)
			if err == nil {
				f.SetBool(b)
			}
		}
		if err != nil {
			return fmt.Errorf("invalid %s", key)
		}
	}
	return nil
}
