// Mock tests must never inherit a developer's real endpoint or credentials.
export function fixtureEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(CHAT_|COMPRESSION_|OPENAI_API_KEY$|PLAYGROUND_CHAT_PROVIDER_FILE$|CTX_CACHE_COMPRESSOR(?:__|_CONFIG_FILE$))/.test(key)) delete env[key];
  }
  return env;
}

export function isolateChatEnvironment(): () => void {
  const matches = (key: string) => key.startsWith("CHAT_") || key === "PLAYGROUND_CHAT_PROVIDER_FILE";
  const previous = Object.fromEntries(Object.entries(process.env).filter(([key]) => matches(key)));
  for (const key of Object.keys(process.env)) if (matches(key)) delete process.env[key];
  return () => {
    for (const key of Object.keys(process.env)) if (matches(key)) delete process.env[key];
    Object.assign(process.env, previous);
  };
}
