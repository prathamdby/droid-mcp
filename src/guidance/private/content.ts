/** Embedded operator guidance, scoped to the tools the operator installs. */
export interface GuideAudience {
  readonly readOnly?: boolean | undefined
  readonly required?: boolean | undefined
  readonly profile?: "compact" | "full" | undefined
  readonly providers?: (() => ReadonlyArray<string>) | undefined
}

export const ROOT_PART = "SKILL.md"
export const TOPICS = ["session-loop", "prompts", "delegation", "tool-families"] as const

const partOfTopic = (topic: (typeof TOPICS)[number]): string => `references/${topic}.md`

export { partOfTopic }

const dispatch = (profile: GuideAudience["profile"]): string =>
  profile === "full"
    ? "Call advertised tools directly. If a completed call returns a ref, continue with `result_read` instead of repeating it."
    : "Call advertised tools directly. For another installed operation, use `tools_search` and `tools_describe`, then `tool_call` or `batch`. Reuse known schemas. Recover a completed result with `result_read`, not by repeating the operation."

const providerNotes = (audience: GuideAudience): string => {
  const active = new Set(audience.providers?.() ?? [])

  return [
    active.has("daemon")
      ? "- Daemon: `daemon_*` and `droid_*` use the configured daemon peer. Session IDs there differ from local ones."
      : "- Daemon tools are not installed.",
    active.has("hosted")
      ? "- Hosted Factory: `rest_*` uses the configured API; hosted computer and session IDs belong to that API."
      : "- Hosted Factory tools are not installed.",
    active.has("context")
      ? "- Prem Context: `context_*` uses a configured store for spaces, documents, and records. Stored sessions cannot run turns."
      : "- Prem Context tools are not installed.",
  ].join("\n")
}

const approval =
  "Destructive, spending, and shared-impact calls that require confirmation return a preview and `confirmToken`. Show the preview to the user. After explicit approval, repeat the exact arguments with the token. Never pass tokens from a batch reference. A token is a two-call interlock, not independent proof of human approval."

const failureIndex = [
  "- `guidance_required`: call `skill_read` with no topic to read the overview.",
  "- `unknown_operation`: check the live inventory. Do not guess a replacement.",
  "- `denied`: check limits in `server_info` and narrow the request.",
  "- `invalid_arguments`: correct the named input. For workspace errors, use a canonical absolute `cwd` in an approved root.",
  "- `artifact_unavailable`: a result ref may be expired, missing, or inaccessible.",
  "- `target_unavailable`: check the configured provider or resource before trying again.",
  "- `delivery_uncertain`: check the upstream outcome; do not assume the operation failed or repeat blindly.",
].join("\n")

export const guideDocuments = (audience: GuideAudience) => {
  const readOnly = audience.readOnly === true
  const profile = audience.profile ?? "compact"
  const backend = providerNotes(audience)

  const prerequisite =
    audience.required !== false
      ? "Read this overview with `skill_read` before a gated call. Local session and daemon tools and configured hosted tools may require that receipt. Context does not require it."
      : "The operator disabled the guidance prerequisite with `--no-guidance`; this guide is still available."

  const overview = [
    "# Droid MCP",
    "Use Droid MCP to run and observe Factory Droid coding sessions in approved local workspaces, and to work with the backends installed by the operator.",
    prerequisite,
    readOnly
      ? "This server is read-only. It does not start sessions or run mutations. Only an operator can enable writes by removing `--read-only` or clearing `DROID_MCP_READ_ONLY`."
      : "For a local job, use `session_create`, `session_stream`, and `session_events`. Keep the returned session ID and resume cursor. Use `session_close` when the work is finished.",
    "Read a focused workflow with `skill_read` and its `topic` argument: session-loop, prompts, delegation, or tool-families. Use the live inventory to determine which operations are installed.",
    backend,
    dispatch(profile),
    readOnly ? "" : approval,
    "Check `server_info` for the active profile, autonomy limit, read-only status, provider roster, and local call aggregates. IDs issued by separate backends are not interchangeable.",
    "HTTP keys isolate local sessions and result refs by default. They do not provide separate upstream identities when the operator configures a shared provider credential.",
  ]
    .filter(Boolean)
    .join("\n\n")

  const sessionLoop = [
    "# Session loop",
    readOnly
      ? "Read `session_list` to find a visible local session. Use `session_events` with its session ID and the last cursor to inspect events without starting work."
      : "Use `session_create` with an approved canonical absolute `cwd` and permitted autonomy level. Run a model turn with `session_stream`; its default wait is 20 seconds and its maximum is 300 seconds. Poll `session_events` with the last observed cursor while the turn runs. Close the session with `session_close` when finished and check any cleanup error.",
    "A local session ID belongs only to the local session tools. If events were omitted, continue at the returned cursor.",
    dispatch(profile),
  ].join("\n\n")

  const prompts = [
    "# Prompts and decisions",
    readOnly
      ? "Use `session_events` to inspect a waiting turn. Read-only clients cannot answer its pending decisions."
      : "Use `session_events` to find an outstanding decision. Show its question and available choices to the user. Answer with `session_respond_permission`, `session_answer_question`, or `session_pick_options`, using the same session and request IDs. Do not invent a choice the peer did not offer.",
    "A guidance receipt does not approve the next action.",
  ].join("\n\n")

  const delegation = [
    "# Backend workflows",
    backend,
    "Use `server_info` to identify installed backends. Use the live inventory to choose a tool from the matching family, and pass only that family's IDs.",
    readOnly ? "Choose reads only; this installation does not dispatch mutations." : approval,
    "Daemon work which runs under unprovable authority is omitted unless the operator opted in with `--allow-unverified-daemon-authority`. A remote TCP daemon does not expose filesystem operations guarded by the local host.",
  ].join("\n\n")

  const families = [
    "# Tool families and recovery",
    backend,
    dispatch(profile),
    "## Failure index",
    failureIndex,
    readOnly
      ? ""
      : "- `confirmation_invalid`: obtain a fresh preview and user approval; do not replay a consumed token.",
  ]
    .filter(Boolean)
    .join("\n\n")

  return [
    { part: ROOT_PART, content: overview, isRoot: true },
    { part: partOfTopic("session-loop"), content: sessionLoop, isRoot: false },
    { part: partOfTopic("prompts"), content: prompts, isRoot: false },
    { part: partOfTopic("delegation"), content: delegation, isRoot: false },
    { part: partOfTopic("tool-families"), content: families, isRoot: false },
  ]
}
