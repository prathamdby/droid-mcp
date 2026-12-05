/**
 * Level 7 `presentation`: compact and full views, discovery, aliases,
 * ranking, sequential batch and recovery after completion.
 *
 * A `View` is assembled strictly from an installed `OperationRoster` —
 * nothing that is not installed is ever advertised, and every count is
 * derived dynamically from the assembled view. The compact profile publishes
 * the intersection of the roster with the direct names plus the five
 * dispatch operations (`tools_search`, `tools_describe`, `tool_call`,
 * `batch`, `result_read`); the full profile publishes every installed
 * operation directly and no dispatch operation at all. There is never a
 * full toolkit beneath compact: undiscovered names are not direct handles,
 * but discovery, describe and dispatch reach exactly the same installed
 * catalog.
 *
 * Invariants:
 * - Direct and discovered calls enter the exact same bound operation through
 *   `Capabilities.invoke`; aliases resolve to canonical ids before dispatch.
 * - `call` and `batch` never read a description for policy, annotations,
 *   prerequisites, target demands or grants (Structural Proof 2).
 * - `Presented` distinguishes `Inline`, `Continuation` and
 *   `CompletedUnpresentable` results. A selection failure after completion
 *   is not an execution failure: the operation already ran exactly once,
 *   and the full safe result is recoverable through the ref.
 * - `batch` is ordered and nontransactional: `$from` reads the full safe
 *   earlier result, never its preview or selected part; `stopOnError`
 *   defaults to true.
 * - `continueResult` delegates paging and selection to `artifacts`, scoped
 *   strictly to `who.caller`; a foreign caller gets the same refusal as a
 *   missing ref.
 *
 * The `daemon-operations`, `hosted-factory` and `prem-context` edges are
 * type-only, so omitted providers contribute zero runtime code.
 */
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

import { Artifacts, Delivery, parseArtifactRef } from "../artifacts/index.ts"
import type { ArtifactRef } from "../artifacts/index.ts"
import {
  CONFIRMATION_FIELD,
  Capabilities,
  OPERATION_FAMILIES,
  argumentJsonSchema,
  isArgumentObject,
  strictArgumentOptions,
} from "../capabilities/index.ts"
import type {
  BoundOperation,
  Catalog,
  Invocation,
  OperationFamily,
  OperationId,
} from "../capabilities/index.ts"
// Type-only edges to the optional providers. These imports are erased at
// compile time; they exist so the boundary checker sees the declared edges
// and so omitted providers never load runtime code.
import type {} from "../daemon-operations/index.ts"
import { TOPICS } from "../guidance/index.ts"
import type {} from "../hosted-factory/index.ts"
import type {} from "../prem-context/index.ts"
import { ReferenceProblem, containsReference, isReferenceObject } from "./private/refs.ts"
import { indexOf, scoreOf, tokensOf } from "./private/search.ts"
import type { SearchEntry } from "./private/search.ts"

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Operations that stay first-class tools, because every turn uses them. */
export const DEFAULT_DIRECT_NAMES: ReadonlyArray<OperationId> = [
  "server_info",
  "skill_read",
  "session_create",
  "session_stream",
  "session_events",
  "session_interrupt",
  "session_close",
  "session_list",
  "session_respond_permission",
  "session_answer_question",
  "session_pick_options",
]

/** The compact dispatch operations, in advertisement order. */
export const COMPACT_DISPATCH_NAMES: ReadonlyArray<OperationId> = [
  "tools_search",
  "tools_describe",
  "tool_call",
  "batch",
  "result_read",
]

export const SEARCH_LIMIT_MAX = 50
export const SEARCH_LIMIT_DEFAULT = 15
export const DESCRIBE_NAMES_MAX = 20
export const BATCH_STEPS_MAX = 20
export const DEFAULT_MAX_INLINE_BYTES = 16_384
export const MIN_MAX_INLINE_BYTES = 1_024
export const MAX_MAX_INLINE_BYTES = 262_144

const SUMMARY_CHARS = 140
const UNKNOWN_NAME_CHARS = 120

const shortName = (name: string): string =>
  name.length > UNKNOWN_NAME_CHARS ? name.slice(0, UNKNOWN_NAME_CHARS - 1) + "…" : name

// ---------------------------------------------------------------------------
// Roster and view assembly
// ---------------------------------------------------------------------------

const rosterBrand: unique symbol = Symbol("droid-mcp-v2/presentation/OperationRoster")
const viewBrand: unique symbol = Symbol("droid-mcp-v2/presentation/View")

/** The structural facts of one installed operation, captured at assembly. */
export interface OperationSnapshot {
  readonly id: OperationId
  readonly aliases: ReadonlyArray<OperationId>
  readonly family: OperationFamily
  readonly description: string
  readonly inputSchema: { readonly [key: string]: Schema.Json }
  readonly annotations: {
    readonly readOnlyHint: boolean
    readonly destructiveHint: boolean
    readonly idempotentHint: boolean
    readonly openWorldHint: boolean
  }
  readonly effect: string
  readonly replay: string
  readonly requiresGuidance: boolean
}

/**
 * An immutable snapshot of installed operations: the catalog of bound
 * entries plus the structural facts of each. Optional providers contribute
 * entries or they contribute nothing; an omitted provider contributes zero
 * runtime code and zero inventory entries.
 */
export interface OperationRoster {
  readonly [rosterBrand]: true
  readonly catalog: Catalog
  readonly descriptions: ReadonlyArray<OperationSnapshot>
}

/**
 * Builds a roster from a catalog and the exact entries it was assembled
 * from. Snapshots are derived from each operation's structural facts — the
 * same facts the binder enforces — so discovery can never drift from what
 * invocation enforces.
 */
export const buildRoster = (
  catalog: Catalog,
  entries: ReadonlyArray<BoundOperation>,
): OperationRoster => ({
  [rosterBrand]: true,
  catalog,
  descriptions: entries.flatMap((entry) =>
    entry.advertised
      ? [
          {
            id: entry.facts.id,
            aliases: entry.facts.aliases ?? [],
            family: entry.facts.family,
            description: entry.facts.description,
            inputSchema: entry.facts.inputSchema,
            annotations: entry.facts.annotations,
            effect: entry.facts.effect,
            replay: entry.facts.replay,
            requiresGuidance: entry.facts.prerequisite !== undefined,
          },
        ]
      : [],
  ),
})

export interface ViewOptions {
  readonly guidanceRequired?: boolean
  readonly readOnly?: boolean
  readonly roster: OperationRoster
  readonly profile: "compact" | "full"
  readonly directNames?: ReadonlyArray<OperationId>
  readonly aliases?: Readonly<Record<string, OperationId>>
  readonly unservedHints?: Readonly<Record<string, ReadonlyArray<string>>>
  readonly maxInlineBytes?: number
  readonly serverName?: string
}

/**
 * An immutable presentation view. Compact advertises only the installed
 * intersection of `directNames` plus the five dispatch tools; full
 * advertises every installed operation. All counts are derived dynamically
 * at assembly — never hand-maintained.
 */
export interface View {
  readonly [viewBrand]: true
  readonly roster: OperationRoster
  readonly profile: "compact" | "full"
  readonly serverName: string
  readonly maxInlineBytes: number
  readonly directNames: ReadonlyArray<OperationId>
  readonly advertisedNames: ReadonlyArray<OperationId>
  readonly toolCount: number
  readonly operationCount: number
  readonly familyCounts: Readonly<Record<OperationFamily, number>>
  readonly providerKinds: ReadonlyArray<string>
}

interface ViewBody extends View {
  readonly guidanceRequired: boolean
  readonly readOnly: boolean
  readonly aliasMap: ReadonlyMap<string, OperationId>
  readonly unserved: ReadonlyMap<string, ReadonlyArray<string>>
  readonly index: ReadonlyMap<OperationId, SearchEntry<OperationSnapshot>>
  readonly rosterOrder: ReadonlyArray<OperationId>
}

const readView = (view: View): ViewBody =>
  // SAFETY: the brand is module-private, so every `View` in existence was
  // constructed by `createView` below with exactly this body.
  view as ViewBody

const clampInlineBytes = (maxInlineBytes: number | undefined): number => {
  if (maxInlineBytes === undefined) return DEFAULT_MAX_INLINE_BYTES

  return Math.min(MAX_MAX_INLINE_BYTES, Math.max(MIN_MAX_INLINE_BYTES, Math.floor(maxInlineBytes)))
}

/**
 * Assembles a view strictly from the installed roster. `directNames` is
 * intersected with what is actually installed: omitting a provider
 * automatically adjusts the advertisement, the counts and the family
 * coverage, because every number below is derived from the filtered arrays.
 */
export const createView = (options: ViewOptions): View => {
  const snapshots = options.roster.descriptions
  const directNames = options.directNames ?? DEFAULT_DIRECT_NAMES

  const installed = new Set(snapshots.map((snapshot) => snapshot.id))
  const installedDirects = directNames.filter((name) => installed.has(name))

  const advertised =
    options.profile === "compact"
      ? [...installedDirects, ...COMPACT_DISPATCH_NAMES]
      : [...snapshots.map((snapshot) => snapshot.id), "result_read"]

  const counts: Record<OperationFamily, number> = {
    server: 0,
    skill: 0,
    session: 0,
    rest: 0,
    context: 0,
    daemon: 0,
    droid: 0,
  }

  for (const snapshot of snapshots) {
    counts[snapshot.family] += 1
  }

  const providerKinds: Array<string> = []

  if (counts.daemon > 0 || counts.droid > 0) providerKinds.push("daemon")

  if (counts.rest > 0) providerKinds.push("hosted")

  if (counts.context > 0) providerKinds.push("context")

  const index = new Map<OperationId, SearchEntry<OperationSnapshot>>()

  for (const snapshot of snapshots) {
    index.set(snapshot.id, indexOf(snapshot))
  }

  const aliasMap = new Map<string, OperationId>()

  if (options.aliases !== undefined) {
    for (const [alias, canonical] of Object.entries(options.aliases)) {
      aliasMap.set(alias, canonical)
    }
  }

  const unserved = new Map<string, ReadonlyArray<string>>()

  if (options.unservedHints !== undefined) {
    for (const [name, replacements] of Object.entries(options.unservedHints)) {
      const served = replacements.filter((replacement) => installed.has(replacement))

      unserved.set(name, served)
    }
  }

  const body: ViewBody = {
    [viewBrand]: true,
    roster: options.roster,
    profile: options.profile,
    readOnly: options.readOnly ?? false,
    guidanceRequired: options.guidanceRequired ?? true,
    serverName: options.serverName ?? "droid-mcp",
    maxInlineBytes: clampInlineBytes(options.maxInlineBytes),
    directNames: Object.freeze(installedDirects.slice()),
    advertisedNames: Object.freeze(advertised.slice()),
    toolCount: advertised.length,
    operationCount: snapshots.length,
    familyCounts: Object.freeze({ ...counts }),
    providerKinds: Object.freeze(providerKinds),
    aliasMap,
    unserved,
    index,
    rosterOrder: snapshots.map((snapshot) => snapshot.id),
  }

  return body
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** One advertised tool in the wire inventory. */
export interface InventoryEntry {
  readonly name: OperationId
  readonly direct: boolean
  readonly description: string
  readonly inputSchema: { readonly [key: string]: Schema.Json }
  readonly annotations?: {
    readonly readOnlyHint: boolean
    readonly destructiveHint: boolean
    readonly idempotentHint: boolean
    readonly openWorldHint: boolean
  }
}

export interface Inventory {
  readonly profile: "compact" | "full"
  readonly serverName: string
  readonly toolCount: number
  readonly operationCount: number
  readonly familyCounts: Readonly<Record<OperationFamily, number>>
  readonly providerKinds: ReadonlyArray<string>
  readonly tools: ReadonlyArray<InventoryEntry>
}

export interface DiscoveryQuery {
  readonly query?: string
  readonly family?: OperationFamily
  readonly readOnly?: boolean
  readonly limit?: number
  readonly offset?: number
  readonly names?: ReadonlyArray<string>
}

export interface DiscoverySummary {
  readonly name: OperationId
  readonly summary: string
  readonly readOnly: boolean
  readonly destructive: boolean
  readonly family: OperationFamily
  readonly requiresGuidance: boolean
}

export interface DiscoveryDetail {
  readonly name: OperationId
  readonly description: string
  readonly inputSchema: { readonly [key: string]: Schema.Json }
  readonly annotations: {
    readonly readOnlyHint: boolean
    readonly destructiveHint: boolean
    readonly idempotentHint: boolean
    readonly openWorldHint: boolean
  }
  readonly effect: string
  readonly replay: string
  readonly family: OperationFamily
  readonly requiresGuidance: boolean
}

export type DiscoveryPage = Data.TaggedEnum<{
  readonly Search: {
    readonly total: number
    readonly nextOffset: number | null
    readonly entries: ReadonlyArray<DiscoverySummary>
  }
  readonly Describe: {
    readonly entries: ReadonlyArray<DiscoveryDetail>
    readonly unknown: ReadonlyArray<string>
    readonly replacements: ReadonlyArray<{
      readonly name: string
      readonly use: ReadonlyArray<string>
    }>
  }
}>

export const DiscoveryPage = Data.taggedEnum<DiscoveryPage>()

export interface CallRequest {
  readonly source?: "direct" | "tool_call"
  readonly name: string
  readonly arguments?: Schema.Json
  readonly select?: string
  readonly maxBytes?: number
}

export interface BatchStepRequest {
  readonly id?: string
  readonly name: string
  readonly arguments?: Schema.Json
  readonly select?: string
}

export interface BatchRequest {
  readonly steps: ReadonlyArray<BatchStepRequest>
  readonly stopOnError?: boolean
  readonly maxBytes?: number
}

/**
 * The three shapes a completed call can take. `Inline` fits the byte
 * budget; `Continuation` retains the encoded result for paging through
 * `continueResult`; `CompletedUnpresentable` means the operation SUCCEEDED
 * and presentation failed afterwards — never a reason to repeat the write.
 */
export type Presented = Data.TaggedEnum<{
  readonly Inline: { readonly value: Schema.Json }
  readonly Continuation: {
    readonly ref: string
    readonly totalBytes: number
    readonly preview: string
    readonly hint: string
  }
  readonly CompletedUnpresentable: {
    readonly code: string
    readonly message: string
    readonly ref: string | undefined
    readonly reason: string
  }
}>

export const Presented = Data.taggedEnum<Presented>()

/** The `{ code, message }` failure shape of a call or a batch step. */
export interface StepFailure {
  readonly code: string
  readonly message: string
  readonly ref?: string
}

export interface BatchStepReport {
  readonly id: string
  readonly name: string
  readonly status: "ok" | "failed" | "skipped"
  readonly presented?: Presented
  readonly failure?: StepFailure
}

export interface BatchReport {
  readonly completed: number
  readonly failed: number
  readonly skipped: number
  readonly steps: ReadonlyArray<BatchStepReport>
}

/**
 * A continuation page read through `continueResult`. A module-owned shape:
 * byte paging and UTF-8 boundary discipline belong to `artifacts` and are
 * translated here without re-exporting cross-module types.
 */
export interface ResultPage {
  readonly ref: string
  readonly chunk: string
  readonly offset: number
  readonly nextOffset: number | null
  readonly totalBytes: number
  readonly done: boolean
  readonly selected?: Presented
}

export interface ResultPageRequest {
  readonly offset?: number
  readonly length?: number
  readonly select?: string
}

// ---------------------------------------------------------------------------
// Tagged errors
// ---------------------------------------------------------------------------

export class ViewRefused extends Schema.TaggedError<ViewRefused>()("ViewRefused", {
  message: Schema.String,
  reason: Schema.String,
}) {}

export class CallFailure extends Schema.TaggedError<CallFailure>()("CallFailure", {
  code: Schema.String,
  message: Schema.String,
  operation: Schema.String,
  ref: Schema.optional(Schema.String),
}) {}

export class InvalidBatch extends Schema.TaggedError<InvalidBatch>()("InvalidBatch", {
  code: Schema.String,
  message: Schema.String,
}) {}

/** One refusal shape for missing, expired or foreign continuation refs. */
export class ResultRefUnavailable extends Schema.TaggedError<ResultRefUnavailable>()(
  "ArtifactUnavailable",
  {
    message: Schema.String,
    ref: Schema.String,
  },
) {}

export class InvalidResultRange extends Schema.TaggedError<InvalidResultRange>()("InvalidRange", {
  message: Schema.String,
  offset: Schema.Number,
  totalBytes: Schema.Number,
  reason: Schema.String,
}) {}

// ---------------------------------------------------------------------------
// Service interface
// ---------------------------------------------------------------------------

export interface PresentationApi {
  readonly metrics: () => Schema.Json
  readonly advertise: (view: View, who: Invocation) => Effect.Effect<Inventory, ViewRefused>
  readonly describe: (
    view: View,
    who: Invocation,
    query: DiscoveryQuery,
  ) => Effect.Effect<DiscoveryPage, ViewRefused>
  readonly call: (
    view: View,
    who: Invocation,
    request: CallRequest,
  ) => Effect.Effect<Presented, CallFailure>
  readonly batch: (
    view: View,
    who: Invocation,
    request: BatchRequest,
  ) => Effect.Effect<BatchReport, InvalidBatch>
  readonly continueResult: (
    who: Invocation,
    ref: string,
    range: ResultPageRequest,
  ) => Effect.Effect<ResultPage, ResultRefUnavailable | InvalidResultRange>
  readonly instructions: (view: View) => string
}

export class Presentation extends Context.Service<Presentation, PresentationApi>()(
  "droid-mcp/presentation",
) {}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const summaryOf = (description: string): string => {
  const end = description.indexOf(". ")
  const sentence = end === -1 ? description : description.slice(0, end + 1)

  return sentence.length <= SUMMARY_CHARS ? sentence : sentence.slice(0, SUMMARY_CHARS - 1) + "…"
}

interface DispatchToolMeta {
  readonly description: string
  readonly inputSchema: { readonly [key: string]: Schema.Json }
}

const maxBytes = Schema.optionalKey(
  Schema.Int.check(
    Schema.isBetween({ minimum: MIN_MAX_INLINE_BYTES, maximum: MAX_MAX_INLINE_BYTES }),
  ),
)

const offset = Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))

const callFields = {
  name: Schema.NonEmptyString,
  arguments: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  select: Schema.optionalKey(Schema.String),
}

const dispatchContract = <S extends Schema.Constraint & { readonly DecodingServices: never }>(
  codec: S,
) => ({
  inputSchema: argumentJsonSchema(codec),
  decode: Schema.decodeUnknownOption(codec, strictArgumentOptions),
})

const dispatchContracts = {
  tools_search: dispatchContract(
    Schema.Struct({
      query: Schema.optionalKey(Schema.String),
      family: Schema.optionalKey(Schema.Literals(OPERATION_FAMILIES)),
      readOnly: Schema.optionalKey(Schema.Boolean),
      limit: Schema.optionalKey(
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: SEARCH_LIMIT_MAX })),
      ),
      offset,
    }),
  ),
  tools_describe: dispatchContract(
    Schema.Struct({
      names: Schema.Array(Schema.NonEmptyString).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(DESCRIBE_NAMES_MAX),
      ),
    }),
  ),
  tool_call: dispatchContract(Schema.Struct({ ...callFields, maxBytes })),
  batch: dispatchContract(
    Schema.Struct({
      steps: Schema.Array(
        Schema.Struct({
          ...callFields,
          id: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(120))),
        }),
      ).check(Schema.isMinLength(1), Schema.isMaxLength(BATCH_STEPS_MAX)),
      stopOnError: Schema.optionalKey(Schema.Boolean),
      maxBytes,
    }),
  ),
  result_read: dispatchContract(
    Schema.Struct({
      ref: Schema.NonEmptyString,
      offset,
      length: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
      select: Schema.optionalKey(Schema.String),
    }),
  ),
} as const

export const dispatchArgumentDecoder = <K extends keyof typeof dispatchContracts>(
  name: K,
): (typeof dispatchContracts)[K]["decode"] => dispatchContracts[name].decode

const dispatchTools: ReadonlyArray<readonly [string, DispatchToolMeta]> = [
  [
    "tools_search",
    {
      description:
        "Find operations by keyword among every installed operation. Returns names, one-line summaries and hints; call tools_describe for a schema, tool_call to run one.",
      inputSchema: dispatchContracts.tools_search.inputSchema,
    },
  ],
  [
    "tools_describe",
    {
      description:
        "Full description, input schema and hints for up to 20 operations, before calling them with tool_call or batch.",
      inputSchema: dispatchContracts.tools_describe.inputSchema,
    },
  ],
  [
    "tool_call",
    {
      description:
        "Run one operation by name with its arguments, exactly as its own tool would run in the full profile: same validation, autonomy cap and failure { code, message }. Returns the result, or a preview and ref for result_read when the result exceeds maxBytes. An invalid_select completion includes a ref to the finished result; do not repeat the operation.",
      inputSchema: dispatchContracts.tool_call.inputSchema,
    },
  ],
  [
    "batch",
    {
      description:
        'Run up to 20 operations in order in one call. An argument value { "$from": "<step id>", "path": "<JSON Pointer>" } is replaced by that part of an earlier step\'s full result, so intermediate results never need to come back. Stops at the first failure unless stopOnError is false. Not a transaction: completed steps stay done.',
      inputSchema: dispatchContracts.batch.inputSchema,
    },
  ],
  [
    "result_read",
    {
      description:
        "Read a stored result from tool_call or batch: a byte range of its JSON text from offset, or the part a select pointer names. Offsets must be UTF-8 character boundaries. Refs expire after idle time.",
      inputSchema: dispatchContracts.result_read.inputSchema,
    },
  ],
]

const dispatchMeta = new Map<string, DispatchToolMeta>(dispatchTools)

const compactDispatchRequired = (view: View, name: string): boolean => {
  const body = readView(view)

  return (
    body.profile === "compact" &&
    !body.advertisedNames.includes(name) &&
    body.index.has(body.aliasMap.get(name) ?? name)
  )
}

const dispatchAnnotations = (body: ViewBody, name: string) => {
  if (name === "batch" || name === "tool_call") {
    return {
      readOnlyHint: body.readOnly,
      destructiveHint: !body.readOnly,
      idempotentHint: false,
      openWorldHint:
        !body.readOnly || body.roster.descriptions.some((op) => op.annotations.openWorldHint),
    }
  }

  return { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
}

// ---------------------------------------------------------------------------
// Invocation failure translation into the { code, message } vocabulary
// ---------------------------------------------------------------------------

const translateFailure = (failure: {
  readonly _tag: string
  readonly code?: string
  readonly message?: string
  readonly detail?: string
}): StepFailure =>
  Match.value(failure._tag).pipe(
    Match.when("InvalidInput", () => {
      const detail =
        failure.detail !== undefined && failure.detail !== failure.message
          ? failure.detail
          : undefined

      return {
        code: "invalid_arguments",
        message: (failure.message ?? "invalid input") + (detail !== undefined ? ": " + detail : ""),
      }
    }),
    Match.when("OperationNotFound", () => ({
      code: "unknown_operation",
      message: failure.message ?? "no operation with that name is visible",
    })),
    Match.when("ConfirmationInvalid", () => ({
      code: "confirmation_invalid",
      message: failure.message ?? "confirmation token is invalid; request a fresh preview",
    })),
    Match.when("GuidanceRequired", () => ({
      code: "guidance_required",
      message:
        (failure.message ?? "the guide must be delivered before this operation") +
        "; call skill_read first",
    })),
    Match.when("Denied", () => ({
      code: "denied",
      message:
        (failure.message ?? "the operation exceeds --max-autonomy") +
        "; call server_info for the active limits",
    })),
    Match.when("authority_unverifiable", () => ({
      code: "authority_unverifiable",
      message: failure.message ?? "effective authority cannot be proven",
    })),
    Match.when("OperationUnverifiable", () => ({
      code: "authority_unverifiable",
      message: failure.message ?? "effective authority cannot be proven",
    })),
    Match.when("TargetUnavailable", () => ({
      code: "target_unavailable",
      message: failure.message ?? "the target is unavailable",
    })),
    Match.when("PeerFailure", () => ({
      code: failure.code === "daemon_method_unsupported" ? failure.code : "peer_failure",
      message: failure.message ?? "the peer rejected the operation",
    })),
    Match.when("MalformedPeerReply", () => ({
      code: "malformed_reply",
      message: failure.message ?? "the peer reply was malformed",
    })),
    Match.when("DeliveryUncertain", () => ({
      code: "delivery_uncertain",
      message: failure.message ?? "delivery of the operation is uncertain; do not repeat it",
    })),
    Match.when("OperationConflict", () => ({
      code: "conflict",
      message: failure.message ?? "the operation conflicts with current state",
    })),
    Match.when("OperationNotVisible", () => ({
      code: "not_visible",
      message: failure.message ?? "the target is not visible to this caller",
    })),
    Match.when("OperationDenied", () => ({
      code: "denied",
      message:
        (failure.message ?? "the operation was denied") +
        "; call server_info for the active limits",
    })),
    Match.when("DisclosureRefused", () => ({
      code: "disclosure_refused",
      message: failure.message ?? "the result cannot cross the disclosure boundary",
    })),
    Match.when("ProtectedBytes", () => ({
      code: "protected_bytes",
      message: failure.message ?? "the result carries protected binary data",
    })),
    Match.orElse(() => ({
      code: "internal_error",
      message: failure.message ?? "the operation failed unexpectedly",
    })),
  )

// ---------------------------------------------------------------------------
// Layer
// ---------------------------------------------------------------------------

/**
 * The released client value as seen through the capabilities boundary. The
 * type is inferred structurally from `Capabilities.invoke`'s public return
 * type — presentation never imports the disclosure module that owns it.
 */
type ClientReleased = Capabilities["Service"]["invoke"] extends (
  ...args: never
) => Effect.Effect<infer A, infer _E, infer _R>
  ? A
  : never

/**
 * Extracts the JSON payload of a released value structurally, without
 * importing disclosure. Only the JsonValue variant carries presentable
 * content; other payloads are not JSON-presentable.
 */
const jsonOfReleased = (released: ClientReleased): Option.Option<Schema.Json> =>
  Match.value(released.payload).pipe(
    Match.when({ _tag: "JsonValue" }, (variant) => Option.some(variant.value)),
    Match.orElse(() => Option.none<Schema.Json>()),
  )

interface StepSuccess {
  readonly ok: true
  readonly released: ClientReleased
}

interface StepFailureOutcome {
  readonly ok: false
  readonly failure: StepFailure
}

type StepOutcome = StepSuccess | StepFailureOutcome

export const presentationLayer: Layer.Layer<Presentation, never, Capabilities | Artifacts> =
  Layer.effect(
    Presentation,
    Effect.gen(function* () {
      const capabilities = yield* Capabilities
      const artifacts = yield* Artifacts

      type Source = "direct" | "tool_call" | "batch"

      type Outcome = "succeeded" | "failed" | "blocked" | "previews"

      interface Counts {
        calls: number
        succeeded: number
        failed: number
        blocked: number
        previews: number
        totalDurationMs: number
        readonly sources: Record<Source, number>
      }

      const operations = new Map<string, Counts>()
      const removedNameHits = new Map<string, number>()
      const sources: Record<Source, number> = { direct: 0, tool_call: 0, batch: 0 }

      const blockedCodes = new Set([
        "denied",
        "authority_unverifiable",
        "guidance_required",
        "invalid_arguments",
        "confirmation_invalid",
        "not_visible",
      ])

      const record = (
        canonical: string,
        source: Source,
        outcome: Outcome,
        duration: number,
      ): void => {
        const counts = operations.get(canonical) ?? {
          calls: 0,
          succeeded: 0,
          failed: 0,
          blocked: 0,
          previews: 0,
          totalDurationMs: 0,
          sources: { direct: 0, tool_call: 0, batch: 0 },
        }

        counts.calls += 1
        counts[outcome] += 1
        counts.sources[source] += 1
        counts.totalDurationMs += duration
        operations.set(canonical, counts)
      }

      const recordRemoved = (body: ViewBody, name: string): void => {
        if (body.unserved.has(name)) removedNameHits.set(name, (removedNameHits.get(name) ?? 0) + 1)
      }

      const metrics = (): Schema.Json => ({
        sources: { ...sources },
        operations: Object.fromEntries(
          [...operations].map(([name, entry]) => [
            name,
            { ...entry, sources: { ...entry.sources } },
          ]),
        ),
        removedNameHits: Object.fromEntries(removedNameHits),
      })

      /**
       * Resolves a caller-supplied name to the canonical operation id: view
       * aliases first, then the discovery index. A name absent from the
       * index may still be a catalog alias the owner declared; the catalog
       * itself decides at invoke time.
       */
      const resolveName = (body: ViewBody, name: string): OperationId =>
        body.aliasMap.get(name) ?? name

      const unknownMessage = (body: ViewBody, name: string): string => {
        const hint = body.unserved.get(name)

        if (hint !== undefined) {
          return (
            shortName(name) +
            " is no longer served; " +
            (hint.length === 0 ? "no replacement is installed" : "use " + hint.join(" or "))
          )
        }

        const next = body.advertisedNames.includes("tools_search") ? "tools_search" : "tools/list"

        const limits = body.readOnly ? "; check --read-only in server_info" : ""

        return "no operation named " + shortName(name) + "; find one with " + next + limits
      }

      /**
       * Runs one operation through the bound pipeline. Direct names and
       * discovered names enter the exact same `Capabilities.invoke` — there
       * is no second dispatch path.
       */
      const runOperation = (
        view: View,
        who: Invocation,
        name: string,
        args: Schema.Json,
        source: Source,
      ): Effect.Effect<StepOutcome> =>
        Effect.gen(function* () {
          const body = readView(view)
          const canonical = resolveName(body, name)
          const started = performance.now()

          const result = yield* Effect.match(
            capabilities.invoke(view.roster.catalog, who, canonical, args),
            {
              onFailure: (error): StepOutcome => ({ ok: false, failure: translateFailure(error) }),
              onSuccess: (released): StepOutcome => ({ ok: true, released }),
            },
          )

          const schema = body.index.get(canonical)?.description.inputSchema["properties"]

          const confirmation =
            schema !== undefined &&
            isArgumentObject(schema) &&
            Object.hasOwn(schema, "confirmToken")

          const confirmed = isArgumentObject(args) && Object.hasOwn(args, "confirmToken")

          const outcome = result.ok
            ? confirmation && !confirmed
              ? "previews"
              : "succeeded"
            : blockedCodes.has(result.failure.code)
              ? "blocked"
              : "failed"

          record(canonical, source, outcome, performance.now() - started)

          return result
        })

      const isKnown = (view: View, name: string): boolean => {
        const body = readView(view)
        const canonical = resolveName(body, name)

        return body.index.has(canonical)
      }

      /**
       * Presents one completed released value. Selection failure after
       * completion is not an execution failure — the operation already ran —
       * so the recovery ref carries the full safe result inside a
       * `CompletedUnpresentable` report.
       */
      const presentValue = (
        who: Invocation,
        released: ClientReleased,
        select: string | undefined,
        maxBytes: number,
      ): Effect.Effect<Presented, never> =>
        Effect.match(artifacts.present(who.caller, released, { maxBytes, select }), {
          onFailure: (failure): Presented =>
            Match.value(failure).pipe(
              Match.when({ _tag: "ArtifactTooLarge" }, (variant) =>
                Presented.CompletedUnpresentable({
                  code: "result_too_large",
                  message: variant.message,
                  ref: undefined,
                  reason: "single_value_limit",
                }),
              ),
              Match.when({ _tag: "ArtifactUnavailable" }, (variant) =>
                Presented.CompletedUnpresentable({
                  code: "result_unavailable",
                  message: variant.message,
                  ref: undefined,
                  reason: "artifact_unavailable",
                }),
              ),
              Match.when({ _tag: "SelectionFailed" }, (variant) =>
                Presented.CompletedUnpresentable({
                  code: "invalid_select",
                  message:
                    variant.message +
                    "; the operation completed. Read its result with result_read using the ref; do not repeat it.",
                  ref: variant.recoveryRef,
                  reason: "invalid_select",
                }),
              ),
              Match.exhaustive,
            ),
          onSuccess: (delivery): Presented =>
            Delivery.$match(delivery, {
              Inline: (variant) =>
                Presented.Inline({
                  value: Option.getOrElse(jsonOfReleased(variant.value), () => null),
                }),
              Preview: (variant) =>
                Presented.Continuation({
                  ref: variant.ref,
                  totalBytes: variant.totalBytes,
                  preview: variant.preview,
                  hint: "result truncated; continue reading with result_read using the ref",
                }),
            }),
        })

      /**
       * Resolves `{ $from, path }` references recursively against the full
       * safe released results of earlier steps. Selection inside a step
       * result goes through `artifacts.part`, which rewraps the selected
       * part into a safe released value rather than reconstructing one.
       */
      const resolveArgs = (
        who: Invocation,
        value: Schema.Json,
        results: ReadonlyMap<string, ClientReleased>,
      ): Effect.Effect<Schema.Json, ReferenceProblem> =>
        Effect.gen(function* () {
          if (!containsReference(value)) return value

          return yield* rewrite(who, value, results)
        })

      const rewrite = (
        who: Invocation,
        value: Schema.Json,
        results: ReadonlyMap<string, ClientReleased>,
      ): Effect.Effect<Schema.Json, ReferenceProblem> =>
        Effect.gen(function* () {
          if (Array.isArray(value)) {
            const items: Array<Schema.Json> = []

            for (const item of value) {
              items.push(yield* rewrite(who, item, results))
            }

            // SAFETY: every element was rewritten from a Schema.Json input
            // through this same total function, so the array is Json.
            return items as Schema.Json
          }

          if (value === null || !isPlainRecord(value)) return value

          if (isReferenceObject(value)) {
            const source = results.get(value.$from)

            if (source === undefined) {
              return yield* Effect.fail(
                new ReferenceProblem({
                  reason: "unknown_step",
                  detail:
                    "$from " + JSON.stringify(value.$from) + " does not name an earlier result",
                }),
              )
            }

            const pointer = value.path ?? ""

            if (pointer === "") {
              return Option.getOrElse(jsonOfReleased(source), () => null)
            }

            const part = yield* artifacts.part(who.caller, source, pointer).pipe(
              Effect.mapError(
                () =>
                  new ReferenceProblem({
                    reason: "missing_part",
                    detail:
                      "$from " +
                      JSON.stringify(value.$from) +
                      (value.path ?? "") +
                      " does not name a part of an earlier result",
                  }),
              ),
            )

            return Option.getOrElse(jsonOfReleased(part), () => null)
          }

          const members: Array<readonly [string, Schema.Json]> = []

          for (const key of Object.keys(value)) {
            const member = value[key]

            members.push([key, yield* rewrite(who, member, results)])
          }

          // SAFETY: every member value was rewritten from a Schema.Json
          // input through this same total function, so the record is Json.
          return Object.fromEntries(members) as Schema.Json
        })

      const isPlainRecord = (
        value: Schema.Json,
      ): value is { readonly [key: string]: Schema.Json } =>
        // SAFETY: Schema.Json's object variant is exactly a record of Json
        // values; arrays and null are excluded above by the caller's check.
        !Array.isArray(value) && value !== null && value instanceof Object

      const clampMaxBytes = (maxBytes: number | undefined, fallback: number): number => {
        if (maxBytes === undefined) return fallback

        return Math.min(MAX_MAX_INLINE_BYTES, Math.max(MIN_MAX_INLINE_BYTES, Math.floor(maxBytes)))
      }

      // -------------------------------------------------------------------
      // advertise
      // -------------------------------------------------------------------

      const advertise: PresentationApi["advertise"] = (view, _who) =>
        Effect.suspend(() => {
          const body = readView(view)

          const tools: Array<InventoryEntry> = []

          for (const name of body.advertisedNames) {
            const snapshot = body.index.get(name)

            if (snapshot !== undefined) {
              tools.push({
                name: snapshot.description.id,
                direct: true,
                description: snapshot.description.description,
                inputSchema: snapshot.description.inputSchema,
                annotations: snapshot.description.annotations,
              })

              continue
            }

            const meta = dispatchMeta.get(name)

            tools.push({
              name,
              direct: false,
              description:
                (body.guidanceRequired && (name === "tools_search" || name === "tool_call")
                  ? "Call skill_read before gated work. "
                  : "") + (meta?.description ?? name),
              inputSchema: meta?.inputSchema ?? {},
              annotations: dispatchAnnotations(body, name),
            })
          }

          return Effect.succeed({
            profile: body.profile,
            serverName: body.serverName,
            toolCount: body.toolCount,
            operationCount: body.operationCount,
            familyCounts: body.familyCounts,
            providerKinds: body.providerKinds,
            tools: Object.freeze(tools),
          })
        })

      // -------------------------------------------------------------------
      // describe
      // -------------------------------------------------------------------

      const describe: PresentationApi["describe"] = (view, _who, query) =>
        Effect.suspend((): Effect.Effect<DiscoveryPage, ViewRefused> => {
          const body = readView(view)

          if (query.names !== undefined) {
            if (query.names.length < 1 || query.names.length > DESCRIBE_NAMES_MAX) {
              return Effect.fail(
                new ViewRefused({
                  message:
                    "describe accepts between 1 and " + String(DESCRIBE_NAMES_MAX) + " names",
                  reason: "names_out_of_range",
                }),
              )
            }

            const entries: Array<DiscoveryDetail> = []
            const unknown: Array<string> = []

            const replacements: Array<{
              readonly name: string
              readonly use: ReadonlyArray<string>
            }> = []

            for (const requested of query.names) {
              const canonical = resolveName(body, requested)
              const snapshot = body.index.get(canonical)

              if (snapshot === undefined) {
                const name = shortName(requested)
                const hint = body.unserved.get(requested)

                unknown.push(name)

                if (hint !== undefined) replacements.push({ name, use: hint })

                continue
              }

              const detail = snapshot.description

              entries.push({
                name: detail.id,
                description: detail.description,
                inputSchema: detail.inputSchema,
                annotations: detail.annotations,
                effect: detail.effect,
                replay: detail.replay,
                family: detail.family,
                requiresGuidance: detail.requiresGuidance,
              })
            }

            return Effect.succeed(DiscoveryPage.Describe({ entries, unknown, replacements }))
          }

          const limit = clampLimit(query.limit, SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX)
          const offset = Math.max(0, Math.floor(query.offset ?? 0))
          const tokens = tokensOf(query.query ?? "")

          const matches: Array<{
            readonly entry: SearchEntry<OperationSnapshot>
            readonly score: number
          }> = []

          for (const id of body.rosterOrder) {
            const entry = body.index.get(id)

            if (entry === undefined) continue

            if (query.family !== undefined && entry.description.family !== query.family) continue

            if (
              query.readOnly !== undefined &&
              entry.description.annotations.readOnlyHint !== query.readOnly
            ) {
              continue
            }

            const score = tokens.length === 0 ? 1 : scoreOf(entry, tokens)

            if (score > 0) matches.push({ entry, score })
          }

          // Stable order for equal scores: roster order. Execution never
          // depends on discovery tie order.
          matches.sort((left, right) => right.score - left.score)

          const page = matches.slice(offset, offset + limit)
          const next = offset + page.length

          return Effect.succeed(
            DiscoveryPage.Search({
              total: matches.length,
              nextOffset: next < matches.length ? next : null,
              entries: page.map(({ entry }) => ({
                name: entry.description.id,
                summary: summaryOf(entry.description.description),
                readOnly: entry.description.annotations.readOnlyHint,
                destructive: entry.description.annotations.destructiveHint,
                family: entry.description.family,
                requiresGuidance: entry.description.requiresGuidance,
              })),
            }),
          )
        })

      const clampLimit = (limit: number | undefined, fallback: number, maximum: number): number => {
        if (limit === undefined) return fallback

        return Math.min(maximum, Math.max(1, Math.floor(limit)))
      }

      // -------------------------------------------------------------------
      // call
      // -------------------------------------------------------------------

      const completeInline = (released: ClientReleased, presented: Presented, select?: string) =>
        Presented.$is("Inline")(presented) && (select === undefined || select === "")
          ? capabilities.completeDelivery(released)
          : Effect.void

      const call: PresentationApi["call"] = (view, who, request) =>
        Effect.gen(function* () {
          const body = readView(view)

          const source = request.source ?? "direct"

          sources[source] += 1

          if (request.source === "direct" && compactDispatchRequired(view, request.name)) {
            record(resolveName(body, request.name), source, "blocked", 0)

            return yield* new CallFailure({
              code: "unknown_operation",
              message: "invoke " + shortName(request.name) + " using tool_call",
              operation: shortName(request.name),
            })
          }

          if (!isKnown(view, request.name)) {
            recordRemoved(body, request.name)

            return yield* Effect.fail(
              new CallFailure({
                code: "unknown_operation",
                message: unknownMessage(body, request.name),
                operation: shortName(request.name),
              }),
            )
          }

          const args = request.arguments === undefined ? {} : request.arguments
          const outcome = yield* runOperation(view, who, request.name, args, source)

          if (!outcome.ok) {
            return yield* Effect.fail(
              new CallFailure({
                code: outcome.failure.code,
                message: outcome.failure.message,
                operation: request.name,
              }),
            )
          }

          return yield* presentValue(
            who,
            outcome.released,
            request.select,
            clampMaxBytes(request.maxBytes, body.maxInlineBytes),
          ).pipe(
            Effect.tap((presented) => completeInline(outcome.released, presented, request.select)),
          )
        })

      // -------------------------------------------------------------------
      // batch
      // -------------------------------------------------------------------

      const batch: PresentationApi["batch"] = (view, who, request) =>
        Effect.gen(function* () {
          if (request.steps.length < 1) {
            return yield* Effect.fail(
              new InvalidBatch({
                code: "invalid_arguments",
                message: "a batch needs at least one step",
              }),
            )
          }

          if (request.steps.length > BATCH_STEPS_MAX) {
            return yield* Effect.fail(
              new InvalidBatch({
                code: "invalid_arguments",
                message: "a batch accepts at most " + String(BATCH_STEPS_MAX) + " steps",
              }),
            )
          }

          const ids = request.steps.map((step, index) => step.id ?? String(index))

          if (new Set(ids).size !== ids.length) {
            return yield* Effect.fail(
              new InvalidBatch({
                code: "invalid_arguments",
                message: "step ids must be unique",
              }),
            )
          }

          for (const step of request.steps) {
            if (step.arguments === undefined || !isArgumentObject(step.arguments)) continue

            const token = step.arguments[CONFIRMATION_FIELD]

            if (token !== undefined && containsReference(token)) {
              return yield* new InvalidBatch({
                code: "invalid_reference",
                message:
                  "batch cannot supply confirmToken from a step result; use a literal token after approval",
              })
            }
          }

          const stopOnError = request.stopOnError ?? true
          const body = readView(view)

          const perStepBytes = Math.min(
            MAX_MAX_INLINE_BYTES,
            Math.max(
              MIN_MAX_INLINE_BYTES,
              Math.floor(
                clampMaxBytes(request.maxBytes, body.maxInlineBytes * 2) / request.steps.length,
              ),
            ),
          )

          const results = new Map<string, ClientReleased>()
          const steps: Array<BatchStepReport> = []

          let stopped = false

          for (const [index, step] of request.steps.entries()) {
            const id = ids[index] ?? String(index)

            if (stopped) {
              steps.push({ id, name: shortName(step.name), status: "skipped" })

              continue
            }

            sources.batch += 1

            if (!isKnown(view, step.name)) {
              recordRemoved(body, step.name)

              steps.push({
                id,
                name: shortName(step.name),
                status: "failed",
                failure: {
                  code: "unknown_operation",
                  message: unknownMessage(body, step.name),
                },
              })

              if (stopOnError) stopped = true

              continue
            }

            const report = yield* Effect.gen(function* () {
              const input = step.arguments === undefined ? {} : step.arguments
              const args = yield* resolveArgs(who, input, results)

              if (
                isArgumentObject(args) &&
                Object.hasOwn(args, CONFIRMATION_FIELD) &&
                !(isArgumentObject(input) && Object.hasOwn(input, CONFIRMATION_FIELD))
              ) {
                return yield* Effect.fail({
                  code: "invalid_reference",
                  message:
                    "batch cannot supply confirmToken from a step result; use a literal token after approval",
                })
              }

              const outcome = yield* runOperation(view, who, step.name, args, "batch")

              if (!outcome.ok) {
                return yield* Effect.fail(outcome.failure)
              }

              // The FULL safe released result feeds later references —
              // before select or preview truncation of the step report.
              results.set(id, outcome.released)

              return yield* presentValue(who, outcome.released, step.select, perStepBytes).pipe(
                Effect.tap((presented) => completeInline(outcome.released, presented, step.select)),
              )
            }).pipe(
              Effect.match({
                onFailure: (failure: StepFailure | ReferenceProblem): BatchStepReport => {
                  if (failure instanceof ReferenceProblem) {
                    return {
                      id,
                      name: step.name,
                      status: "failed",
                      failure: { code: "invalid_reference", message: failure.message },
                    }
                  }

                  return { id, name: step.name, status: "failed", failure }
                },
                onSuccess: (presented): BatchStepReport => ({
                  id,
                  name: step.name,
                  status: "ok",
                  presented,
                }),
              }),
            )

            steps.push(report)

            if (report.status === "failed" && stopOnError) stopped = true
          }

          return {
            completed: countStatus(steps, "ok"),
            failed: countStatus(steps, "failed"),
            skipped: countStatus(steps, "skipped"),
            steps,
          }
        })

      const countStatus = (steps: ReadonlyArray<BatchStepReport>, status: string): number => {
        let count = 0

        for (const step of steps) {
          if (step.status === status) count += 1
        }

        return count
      }

      // -------------------------------------------------------------------
      // continueResult
      // -------------------------------------------------------------------

      const continueResult: PresentationApi["continueResult"] = (who, ref, range) =>
        Effect.gen(function* () {
          const parsed = parseArtifactRef(ref)

          if (Option.isNone(parsed)) {
            return yield* Effect.fail(
              new ResultRefUnavailable({
                message:
                  "artifact is unavailable; it expired, never existed or belongs to another caller",
                ref,
              }),
            )
          }

          const artifactRef: ArtifactRef = parsed.value

          const mapFailure = (failure: {
            readonly _tag: string
            readonly message: string
            readonly ref?: string
            readonly offset?: number
            readonly totalBytes?: number
            readonly reason?: string
          }): ResultRefUnavailable | InvalidResultRange =>
            Match.value(failure).pipe(
              Match.when(
                { _tag: "InvalidRange" },
                (variant) =>
                  new InvalidResultRange({
                    message: variant.message,
                    offset: variant.offset ?? 0,
                    totalBytes: variant.totalBytes ?? 0,
                    reason: variant.reason ?? "invalid_range",
                  }),
              ),
              Match.orElse(
                (variant) => new ResultRefUnavailable({ message: variant.message, ref }),
              ),
            )

          const page = yield* artifacts
            .read(who.caller, artifactRef, {
              offset: range.offset,
              length: range.length,
              select: range.select,
            })
            .pipe(Effect.mapError(mapFailure))

          return {
            ref,
            chunk: page.chunk,
            offset: page.offset,
            nextOffset: page.nextOffset,
            totalBytes: page.totalBytes,
            done: page.done,
          }
        })

      // -------------------------------------------------------------------
      // instructions
      // -------------------------------------------------------------------

      const instructions: PresentationApi["instructions"] = (view) => {
        const body = readView(view)
        const backends: Array<string> = []

        if (body.providerKinds.includes("daemon"))
          backends.push("local daemon sessions and automations")

        if (body.providerKinds.includes("hosted")) backends.push("the hosted Factory API")

        if (body.providerKinds.includes("context"))
          backends.push("Prem Context spaces and documents")

        const purpose =
          "Use Droid MCP to run and observe Factory Droid coding sessions in approved local workspaces" +
          (backends.length === 0 ? "." : " and to work with " + backends.join(", ") + ".")

        const gatedFamilies = OPERATION_FAMILIES.filter((family) =>
          body.roster.descriptions.some(
            (entry) => entry.family === family && entry.requiresGuidance,
          ),
        ).map((family) => family + "_*")

        const topics = TOPICS.join(", ")

        const guidance =
          body.guidanceRequired && gatedFamilies.length > 0
            ? "Call skill_read with no topic first before " +
              gatedFamilies.join(", ") +
              " operations that require guidance; pass topic (" +
              topics +
              ") for focused guides."
            : "Call skill_read (optional topic: " +
              topics +
              ") for workflow guidance; " +
              (body.guidanceRequired
                ? "no installed operations require a receipt."
                : "the receipt gate is disabled.")

        return [
          purpose,
          guidance,
          "Keep IDs separate: local session_*, daemon daemon_*/droid_*, hosted rest_*, and stored context_* IDs are not interchangeable.",
          body.readOnly
            ? "This server is read-only: mutations and session starts are disabled. Ask the operator to remove --read-only or clear DROID_MCP_READ_ONLY for writes."
            : "Destructive, spending, and shared-impact operations that require confirmation first return { preview: true, confirmToken }. Show the preview to the user and add confirmToken to the same arguments only after explicit approval. Never chain preview tokens in batch.",
          "Recover truncated results or failed selections with result_read and the returned ref. Do not repeat the operation.",
          body.profile === "compact"
            ? "Call advertised direct tools without searching. For other installed operations, use tools_search, then tools_describe and tool_call or batch. Reuse known schemas."
            : "Call advertised tools directly; use result_read for any truncated ref.",
        ].join(" ")
      }

      return { advertise, describe, call, batch, continueResult, instructions, metrics }
    }),
  )
