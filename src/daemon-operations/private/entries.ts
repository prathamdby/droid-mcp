/**
 * The per-method operation semantics of the daemon surface.
 *
 * Every bound operation is assembled from two pieces that never mix: the
 * reviewed wire evidence (`factory-dialect`'s codec for the method) and the
 * product semantics declared here — the canonical operation id, family,
 * effect kind, replay rule, authority treatment and output sensitivity. The
 * wire evidence alone never publishes anything: a method absent from this
 * file has no entry even when its codec exists, and a method absent from the
 * reviewed manifest has no codec even when semantics exist for it.
 */
import { isAbsolute, sep } from "node:path"

import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

import type { AutonomyLevel } from "../../authority/index.ts"
import { InvalidInput } from "../../capabilities/index.ts"
import type { ConfirmationPolicy } from "../../capabilities/index.ts"
import type { WorkspacesApi } from "../../workspace/index.ts"

const AutonomyLevelSchema = Schema.Literals(["off", "low", "medium", "high"])

const AutonomyModeSchema = Schema.Literals([
  "normal",
  "spec",
  "auto-low",
  "auto-medium",
  "auto-high",
])

const SubagentAutonomySchema = Schema.Literals(["off", "low", "medium", "high", "inherit"])

/** A JSON record: the decoded shape of every wire parameter object here. */
export const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json)

/** Decodes a wire object into its record form; anything else is absent. */
export const decodeJsonRecord = (
  value: Schema.Json,
): Option.Option<Readonly<Record<string, Schema.Json>>> =>
  Schema.decodeUnknownOption(JsonRecordSchema)(value)

/** The product semantics one served daemon method is bound with. */
export interface MethodSemantics {
  readonly effect: "read" | "configure" | "session_load" | "queued_work"
  readonly destructive: boolean
  readonly confirmation?: ConfirmationPolicy<never>["kind"]
  readonly initialize: boolean
  readonly sensitive: boolean
  readonly description: string
}

/** Wire methods the session runtime owns; this module never binds them. */
export const SESSION_OWNED_METHODS: ReadonlySet<string> = new Set([
  "droid.initialize_session",
  "droid.add_user_message",
  "droid.interrupt_session",
  "droid.close_session",
  "droid.request_permission",
  "droid.ask_user",
  "droid.pick_options",
  "droid.session_notification",
])

/** Exec-session reads the daemon socket does not serve; never bound here. */
export const DAEMON_UNSERVED_METHODS: ReadonlySet<string> = new Set([
  "droid.list_skills",
  "droid.list_tools",
  "droid.list_mcp_tools",
  "droid.list_mcp_registry",
])

/** The connection handshake is transport evidence, never a public operation. */
export const TRANSPORT_METHODS: ReadonlySet<string> = new Set(["daemon.authenticate"])

/** The peer picks the repository, with no wire field to bind it to an admitted path. */
export const UNVERIFIABLE_WORKSPACE_METHODS: ReadonlySet<string> = new Set([
  "daemon.create_pr",
  "daemon.git_commit",
  "daemon.git_push",
])

/**
 * Queued work: the autonomy a submitted message runs under on an existing
 * daemon session is a property of that session, so no request field proves
 * enforcement and the operator passthrough is the only path.
 */
export const QUEUED_WORK_METHODS: ReadonlySet<string> = new Set([
  "daemon.add_user_message",
  "daemon.run_automation",
  "daemon.dispatch_automation_run",
  "droid.resolve_queued_user_message",
  "daemon.resolve_queued_user_message",
])

/**
 * Saved-session loads restore whatever authority the session was saved with;
 * no request field narrows it, so enforcement can never be proven here.
 */
export const SESSION_LOAD_METHODS: ReadonlySet<string> = new Set([
  "daemon.load_session",
  "droid.load_session",
])

/** Only reviewed reads may appear in read-only mode or replay after handoff. */
const READ_METHODS: ReadonlySet<string> = new Set([
  "daemon.check_folder_trust",
  "daemon.get_automation_history",
  "daemon.get_automation_visual",
  "daemon.get_checkout_metadata",
  "daemon.get_context_breakdown",
  "daemon.get_default_settings",
  "daemon.get_git_diff",
  "daemon.get_git_diff_file_contents",
  "daemon.get_mcp_config",
  "daemon.get_rewind_info",
  "daemon.get_semantic_diff_cache",
  "daemon.get_session_messages",
  "daemon.get_session_turn_outcome",
  "daemon.get_user_preferences_state",
  "daemon.get_workspace_file_content",
  "daemon.inspect_mission_readiness",
  "daemon.inspect_worktree_deletion",
  "daemon.list_automations",
  "daemon.list_available_plugins",
  "daemon.list_available_sessions",
  "daemon.list_commands",
  "daemon.list_crons",
  "daemon.list_files",
  "daemon.list_git_branches",
  "daemon.list_installed_plugins",
  "daemon.list_managed_worktrees",
  "daemon.list_marketplaces",
  "daemon.list_mcp_registry",
  "daemon.list_mcp_servers",
  "daemon.list_mcp_tools",
  "daemon.list_models",
  "daemon.list_opened_sessions",
  "daemon.list_skills",
  "daemon.list_terminals",
  "daemon.list_worktree_setup_profiles",
  "daemon.search_files",
  "daemon.search_sessions",
  "daemon.sf.get_workstream",
  "daemon.sf.list_activities",
  "daemon.sf.list_changes",
  "daemon.sf.list_events",
  "daemon.sf.list_signals",
  "daemon.sf.list_workstreams",
  "daemon.validate_working_directory",
  "droid.get_context_stats",
  "droid.get_rewind_info",
  "droid.list_mcp_servers",
])

/** Consequential configure effects, keyed by the reviewed method. */
const CONFIRMATION_METHODS = new Map<string, NonNullable<MethodSemantics["confirmation"]>>([
  ["daemon.add_marketplace", "shared_impact"],
  ["daemon.add_mcp_server", "shared_impact"],
  ["daemon.apply_automation_config", "destructive"],
  ["daemon.apply_user_preferences", "destructive"],
  ["daemon.archive_session", "destructive"],
  ["daemon.cleanup_worktree", "destructive"],
  ["daemon.clear_mcp_auth", "destructive"],
  ["daemon.checkout_git_branch", "shared_impact"],
  ["daemon.create_automation", "shared_impact"],
  ["daemon.create_cron", "shared_impact"],
  ["daemon.delete_automation", "destructive"],
  ["daemon.delete_cron", "destructive"],
  ["daemon.delete_custom_model", "destructive"],
  ["daemon.delete_worktree_setup_profile", "destructive"],
  ["daemon.dispatch_automation_run", "spending"],
  ["daemon.execute_rewind", "destructive"],
  ["daemon.fork_automation", "shared_impact"],
  ["daemon.hold_session_crons", "shared_impact"],
  ["daemon.install_plugin", "shared_impact"],
  ["daemon.kill_worker_session", "destructive"],
  ["daemon.pause_automation", "shared_impact"],
  ["daemon.remove_marketplace", "destructive"],
  ["daemon.remove_mcp_server", "destructive"],
  ["daemon.resume_automation", "spending"],
  ["daemon.resume_session_crons", "spending"],
  ["daemon.run_automation", "spending"],
  ["daemon.save_worktree_setup_profile", "shared_impact"],
  ["daemon.set_plugin_enabled", "shared_impact"],
  ["daemon.sf.create_workstream", "shared_impact"],
  ["daemon.sf.delete_workstream", "destructive"],
  ["daemon.sf.publish_workstream_content", "shared_impact"],
  ["daemon.sf.update_workstream", "shared_impact"],
  ["daemon.toggle_mcp_server", "shared_impact"],
  ["daemon.toggle_mcp_tool", "shared_impact"],
  ["daemon.trust_folder", "shared_impact"],
  ["daemon.uninstall_plugin", "destructive"],
  ["daemon.update_automation", "shared_impact"],
  ["daemon.update_automation_model", "shared_impact"],
  ["daemon.update_automation_privacy", "shared_impact"],
  ["daemon.update_automation_prompt", "shared_impact"],
  ["daemon.update_automation_schedule", "shared_impact"],
  ["daemon.update_cron", "shared_impact"],
  ["daemon.update_marketplace", "shared_impact"],
  ["daemon.update_mcp_config", "destructive"],
  ["daemon.update_plugin", "shared_impact"],
  ["daemon.update_session_defaults", "shared_impact"],
  ["daemon.upsert_custom_model", "shared_impact"],
  ["daemon.write_terminal_data", "destructive"],
  ["daemon.write_workspace_file_content", "destructive"],
  ["droid.add_mcp_server", "shared_impact"],
  ["droid.clear_mcp_auth", "destructive"],
  ["droid.execute_rewind", "destructive"],
  ["droid.kill_worker_session", "destructive"],
  ["droid.remove_mcp_server", "destructive"],
  ["droid.toggle_mcp_server", "shared_impact"],
  ["droid.toggle_mcp_tool", "shared_impact"],
])

/** Parameters that can carry tokens or other secrets a reply must never echo. */
const SENSITIVE_METHODS: ReadonlySet<string> = new Set([
  "daemon.get_mcp_config",
  "daemon.initialize_session",
  "daemon.load_session",
  "droid.load_session",
  "daemon.add_mcp_server",
  "droid.add_mcp_server",
  "daemon.update_mcp_config",
  "daemon.upsert_custom_model",
  "daemon.submit_mcp_auth_code",
  "droid.submit_mcp_auth_code",
  "daemon.submit_mcp_auth_error",
  "daemon.create_terminal",
  "daemon.submit_bug_report",
  "droid.submit_bug_report",
])

/** Canonical operation id: replace every wire namespace separator with an underscore. */
export const operationIdOf = (method: string): string => method.replaceAll(".", "_")

/** Operation family: the wire prefix maps exactly onto the catalog family. */
export const familyOf = (method: string): "daemon" | "droid" =>
  method.startsWith("droid.") ? "droid" : "daemon"

/** Description text is display-only; nothing ever reads it back for policy. */
const descriptionOf = (method: string): string =>
  "Daemon operation " +
  operationIdOf(method) +
  " (SDK method " +
  method +
  "). Consult the operation reference before use."

const LEVEL_RANKS: Readonly<Record<AutonomyLevel, number>> = {
  off: 0,
  low: 1,
  medium: 2,
  high: 3,
}

const levelRank = (level: AutonomyLevel): number => LEVEL_RANKS[level]

type AutonomyMode = "normal" | "spec" | "auto-low" | "auto-medium" | "auto-high"

const MODE_LEVELS: Readonly<Record<AutonomyMode, AutonomyLevel | undefined>> = {
  normal: undefined,
  spec: undefined,
  "auto-low": "low",
  "auto-medium": "medium",
  "auto-high": "high",
}

/**
 * Maps the wire autonomy mode onto the autonomy level it grants. `normal`
 * and `spec` grant no auto authority and have no level.
 */
export const modeLevelOf = (mode: AutonomyMode): AutonomyLevel | undefined => MODE_LEVELS[mode]

const CAP_MODES: Readonly<
  Record<AutonomyLevel, "normal" | "auto-low" | "auto-medium" | "auto-high">
> = {
  off: "normal",
  low: "auto-low",
  medium: "auto-medium",
  high: "auto-high",
}

/** Writes the wire mode spelling for one autonomy level. */
export const capModeOf = (
  cap: AutonomyLevel,
): "normal" | "auto-low" | "auto-medium" | "auto-high" => CAP_MODES[cap]

/** True when `requested` does not exceed `cap`. */
export const levelWithinCap = (requested: AutonomyLevel, cap: AutonomyLevel): boolean =>
  levelRank(requested) <= levelRank(cap)

/**
 * Reads the autonomy level a wire mode field states, accepting only the
 * exact five spellings the schema admits.
 */
export const readModeField = (
  value: Schema.Json | undefined,
): "normal" | "spec" | "auto-low" | "auto-medium" | "auto-high" | undefined =>
  Option.getOrUndefined(Schema.decodeUnknownOption(AutonomyModeSchema)(value))

/** Reads a wire autonomy level field, accepting only the four spellings. */
export const readLevelField = (value: Schema.Json | undefined): AutonomyLevel | undefined =>
  Option.getOrUndefined(Schema.decodeUnknownOption(AutonomyLevelSchema)(value))

/** Subagent autonomy: the five spellings plus `inherit` (the parent level). */
export const readSubagentLevelField = (
  value: Schema.Json | undefined,
): AutonomyLevel | "inherit" | undefined =>
  Option.getOrUndefined(Schema.decodeUnknownOption(SubagentAutonomySchema)(value))

/**
 * The autonomy levels the request parameters state explicitly across the
 * three authority fields. `inherit` is the parent's level, not a new one, so
 * it contributes nothing here. `skipPermissionsUnsafe: true` is high-only
 * authority: it contributes `high`.
 */
export const explicitLevelsOf = (
  params: Readonly<Record<string, Schema.Json>>,
): ReadonlyArray<AutonomyLevel> => {
  const levels: Array<AutonomyLevel> = []

  const level = readLevelField(params["autonomyLevel"])

  if (level !== undefined) levels.push(level)

  const mode = readModeField(params["autonomyMode"])

  if (mode !== undefined) {
    const granted = modeLevelOf(mode)

    if (granted !== undefined) levels.push(granted)
  }

  const subagent = readSubagentLevelField(params["subagentAutonomyLevel"])

  if (subagent !== undefined && subagent !== "inherit") levels.push(subagent)

  if (params["skipPermissionsUnsafe"] === true) levels.push("high")

  return levels
}

/**
 * The semantics table for one method, derived once from the structural sets
 * above. Only the reviewed read set receives read admission or replay.
 */
export const semanticsOf = (method: string): MethodSemantics => {
  const initialize = method === "daemon.initialize_session"
  const confirmation = CONFIRMATION_METHODS.get(method)

  if (SESSION_LOAD_METHODS.has(method)) {
    return {
      effect: "session_load",
      destructive: false,
      initialize,
      sensitive: SENSITIVE_METHODS.has(method),
      description: descriptionOf(method),
    }
  }

  if (QUEUED_WORK_METHODS.has(method)) {
    return {
      effect: "queued_work",
      destructive: false,
      confirmation,
      initialize,
      sensitive: SENSITIVE_METHODS.has(method),
      description: descriptionOf(method),
    }
  }

  if (confirmation !== undefined || !READ_METHODS.has(method)) {
    return {
      effect: "configure",
      destructive: confirmation === "destructive",
      confirmation,
      initialize,
      sensitive: SENSITIVE_METHODS.has(method),
      description: descriptionOf(method),
    }
  }

  return {
    effect: "read",
    destructive: false,
    initialize,
    sensitive: SENSITIVE_METHODS.has(method),
    description: descriptionOf(method),
  }
}

const isRecord = Schema.is(JsonRecordSchema)
const isString = Schema.is(Schema.String)

// Reviewed filesystem fields in the request codecs, including nested
// attachment, rewind, cron scope, and pull request lookup objects.
const PATH_FIELDS: ReadonlySet<string> = new Set([
  "basePath",
  "cwd",
  "filePath",
  "prevFilePath",
  "repoDir",
  "runtimeSettingsPath",
  "sessionCwd",
  "sessionLocation",
  "specSaveDir",
  "workingDirectory",
  "worktreeDir",
  "worktreeDirectory",
  "worktreePath",
])

const PATH_ARRAYS: ReadonlySet<string> = new Set(["directories", "imagePaths"])
const RELATIVE_TO_CWD: ReadonlySet<string> = new Set(["filePath", "prevFilePath", "path"])
const DIRECTORY_NAMES: ReadonlySet<string> = new Set(["automationDirName", "localDirName"])

const NEEDS_CWD: ReadonlySet<string> = new Set([
  "daemon.create_terminal",
  "daemon.get_git_diff",
  "daemon.get_git_diff_file_contents",
  "daemon.get_workspace_file_content",
  "daemon.list_files",
  "daemon.search_files",
  "daemon.write_workspace_file_content",
])

const hostPathField = (name: string): boolean =>
  PATH_FIELDS.has(name) || PATH_ARRAYS.has(name) || DIRECTORY_NAMES.has(name) || name === "path"

export const requiresHostWorkspace = (method: string, schema: Schema.Json): boolean => {
  if (NEEDS_CWD.has(method) || (method.startsWith("daemon.") && method.endsWith("_terminal")))
    return true

  if (method === "daemon.write_terminal_data" || method === "daemon.list_terminals") return true

  const visit = (value: Schema.Json): boolean => {
    if (Array.isArray(value)) return value.some(visit)

    if (!isRecord(value)) return false

    const properties = value["properties"]

    if (isRecord(properties) && Object.keys(properties).some(hostPathField)) return true

    return Object.values(value).some(visit)
  }

  return visit(schema)
}

export const admitPaths = (
  workspaces: WorkspacesApi,
  method: string,
  input: Readonly<Record<string, Schema.Json>>,
): Effect.Effect<Readonly<Record<string, Schema.Json>>, InvalidInput> => {
  const cwd = input["cwd"]

  if (NEEDS_CWD.has(method) && !isString(cwd)) {
    return Effect.fail(new InvalidInput({ message: "provide cwd inside a workspace root" }))
  }

  const check = (name: string, path: string): Effect.Effect<string, InvalidInput> => {
    const failure = () =>
      new InvalidInput({
        message:
          name +
          " must name a canonical absolute path inside an approved workspace root; ask the operator to add --workspace-root if needed",
      })

    if (path.trim().length === 0 || path.includes("\0")) return Effect.fail(failure())

    const absolute = isAbsolute(path)
      ? path
      : RELATIVE_TO_CWD.has(name) && isString(cwd) && isAbsolute(cwd)
        ? cwd + sep + path
        : undefined

    if (absolute === undefined || path.split(sep).includes("..")) return Effect.fail(failure())

    return workspaces
      .admit(absolute, { canonical: true, allowMissing: name !== "cwd" })
      .pipe(Effect.mapError(failure))
  }

  const visit = (value: Schema.Json): Effect.Effect<Schema.Json, InvalidInput> =>
    Effect.gen(function* () {
      if (Array.isArray(value)) {
        return yield* Effect.forEach(value, visit)
      }

      if (!isRecord(value)) return value

      if (
        method === "daemon.resolve_pull_request_statuses" &&
        value["kind"] === "branch" &&
        !isString(value["cwd"])
      ) {
        return yield* new InvalidInput({ message: "provide cwd for each branch workspace root" })
      }

      const entries: Array<readonly [string, Schema.Json]> = []

      for (const [name, member] of Object.entries(value)) {
        let canonical = member

        if (isString(member)) {
          if (
            DIRECTORY_NAMES.has(name) &&
            (member === "." || member === ".." || !/^[^/\\\0]+$/.test(member))
          ) {
            return yield* new InvalidInput({ message: name + " must be a single directory name" })
          }

          if (name === "path" && value["source"] === "git-subdir") {
            if (member.length === 0 || isAbsolute(member) || member.split(/[/\\]/).includes("..")) {
              return yield* new InvalidInput({
                message: "marketplace path must be inside the clone",
              })
            }
          } else if (PATH_FIELDS.has(name) || name === "path") {
            canonical = yield* check(name, member)
          }
        } else if (PATH_ARRAYS.has(name) && Array.isArray(member)) {
          canonical = yield* Effect.forEach(member, (path) =>
            isString(path) ? check(name, path) : Effect.succeed(path),
          )
        } else if (name !== "env" && name !== "configuration" && name !== "schema") {
          canonical = yield* visit(member)
        }

        entries.push([name, canonical])
      }

      return Object.fromEntries(entries)
    })

  return Effect.gen(function* () {
    const result = yield* visit(input)

    if (!isRecord(result))
      return yield* new InvalidInput({ message: "expected workspace arguments" })

    const repository = result["cwd"]

    if (method === "daemon.checkout_git_branch" && isString(repository)) {
      const cwd = yield* workspaces.admitRepository(repository).pipe(
        Effect.mapError(
          () =>
            new InvalidInput({
              message: "Git worktree and metadata must be inside a workspace root",
            }),
        ),
      )

      return Object.fromEntries([...Object.entries(result), ["cwd", cwd]])
    }

    return result
  })
}

const SECRET_FIELDS: ReadonlySet<string> = new Set([
  "apiKey",
  "clientSecret",
  "token",
  "extraHeaders",
  "awsAuthRefresh",
  "awsCredentialExport",
  "apiKeyHelper",
  "headers",
  "env",
])

/** Configuration commands, arguments, URLs and diagnostics can carry stored credentials. */
export const mcpConfigMetadata = (reply: Schema.Json) => {
  const servers = isRecord(reply) ? reply["servers"] : undefined

  return {
    servers: Array.isArray(servers)
      ? servers.flatMap((entry) => {
          if (!isRecord(entry) || !isString(entry["name"]) || !isString(entry["source"])) return []

          const info = { name: entry["name"], source: entry["source"] }
          const status = entry["status"]

          return [isString(status) ? { ...info, status } : info]
        })
      : [],
  } satisfies Schema.Json
}

export const submittedSecrets = (
  method: string,
  input: Readonly<Record<string, Schema.Json>>,
): ReadonlyArray<string> => {
  const values: Array<string> = []

  const visit = (value: Schema.Json, covered: boolean): void => {
    if (isString(value)) {
      if (covered) values.push(value)
    } else if (Array.isArray(value)) {
      for (const member of value) visit(member, covered)
    } else if (isRecord(value)) {
      for (const [name, member] of Object.entries(value)) {
        if (name === "headers" && Array.isArray(member)) {
          for (const header of member) {
            if (isRecord(header) && isString(header["value"])) values.push(header["value"])
          }
        } else {
          visit(member, covered || SECRET_FIELDS.has(name))
        }
      }
    }
  }

  visit(input, false)

  if (method.endsWith(".submit_mcp_auth_code") && isString(input["code"])) {
    values.push(input["code"])
  }

  if (method.includes(".submit_mcp_auth_") && isString(input["state"])) {
    values.push(input["state"])
  }

  return values
}
