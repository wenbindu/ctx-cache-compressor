package provider

import (
	"fmt"
	"os"
	"strconv"
	"strings"
)

// Nonempty, consumer-specific environment values override the selected profile
// (or legacy defaults). Credentials never cross between chat and compression.
func applyEnvironment(p Profile) (Profile, error) {
	for name, field := range map[string]*string{
		"COMPRESSION_ADAPTER":  &p.Adapter,
		"COMPRESSION_BASE_URL": &p.BaseURL,
		"COMPRESSION_MODEL":    &p.Options.Model,
	} {
		if value := strings.TrimSpace(os.Getenv(name)); value != "" {
			*field = value
		}
	}
	if value := strings.TrimSpace(os.Getenv("COMPRESSION_MAX_TOKENS")); value != "" {
		n, err := strconv.Atoi(value)
		if err != nil || n < 1 {
			return p, fmt.Errorf("COMPRESSION_MAX_TOKENS must be a positive integer")
		}
		p.Options.MaxOutputTokens = n
	}
	if value := strings.TrimSpace(os.Getenv("COMPRESSION_TEMPERATURE")); value != "" {
		n, err := strconv.ParseFloat(value, 64)
		if err != nil {
			return p, fmt.Errorf("COMPRESSION_TEMPERATURE must be a finite number between 0 and 2")
		}
		p.Options.Temperature = n
	}
	if strings.TrimSpace(os.Getenv("COMPRESSION_API_KEY")) != "" {
		p.CredentialEnv, p.CredentialFile = "COMPRESSION_API_KEY", ""
	}
	return p, validate(p)
}
