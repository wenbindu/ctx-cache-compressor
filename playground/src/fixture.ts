import turns from "../../testdata/five-turns.json";

/** Five preset chat turns for the compression demo. */
export async function loadFiveTurns(request: <T>(path: string, init?: RequestInit) => Promise<T>): Promise<string> {
  const { session_id: id } = await request<{ session_id: string }>("/sessions", {
    method: "POST", body: JSON.stringify({ auto_compress: false }),
  });
  let version: string | undefined;
  for (const turn of turns) {
    for (const role of ["user", "assistant"] as const) {
      const result = await request<{ context_version: string }>(`/sessions/${id}/messages`, {
        method: "POST", body: JSON.stringify({ role, content: turn[role], expected_version: version,
          ...(role === "user" ? { system_prompt: turn.prompt, variables: turn.variables } : {}),
        }),
      });
      version = result.context_version;
    }
  }
  return id;
}
