/**
 * Typed inspection of wire payloads. `Schema.Json` values produced by the
 * sessions pipeline are decoded into named domain shapes at the boundary —
 * never probed with `Reflect.get` — so every read carries checked evidence.
 */
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

import { isArgumentObject, strictArgumentOptions } from "../../capabilities/index.ts"

export type JsonObject = { readonly [key: string]: Schema.Json }

export const isJsonObject = isArgumentObject

/** The fields of an encoded session turn payload this module reads. */
const SessionTurnPayloadSchema = Schema.Struct({
  sessionId: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.String),
  cursor: Schema.optionalKey(Schema.Number),
  truncated: Schema.optionalKey(Schema.Boolean),
  omittedCount: Schema.optionalKey(Schema.Number),
  outstandingDecisions: Schema.optionalKey(Schema.Array(Schema.Json)),
})

export interface SessionTurnPayload {
  readonly sessionId: string | undefined
  readonly status: string | undefined
  readonly cursor: number | undefined
  readonly truncated: boolean
  readonly omittedCount: number | undefined
  readonly decisions: ReadonlyArray<Schema.Json>
}

/** Decodes the readable fields of an encoded session turn payload. */
export const readSessionTurnPayload = (value: Schema.Json): SessionTurnPayload | undefined => {
  if (!isJsonObject(value)) return undefined

  const decoded = Schema.decodeUnknownOption(SessionTurnPayloadSchema)(value)

  if (Option.isNone(decoded)) return undefined

  return {
    sessionId: decoded.value.sessionId,
    status: decoded.value.status,
    cursor: decoded.value.cursor,
    truncated: decoded.value.truncated === true,
    omittedCount: decoded.value.omittedCount,
    decisions: decoded.value.outstandingDecisions ?? [],
  }
}

/** One encoded outstanding decision's wire shape. */
const OutstandingDecisionSchema = Schema.Struct({
  requestId: Schema.String,
  kind: Schema.Literals(["permission", "question", "options"]),
})

export interface OutstandingDecision {
  readonly requestId: string
  readonly kind: "permission" | "question" | "options"
  readonly raw: JsonObject
}

/** Decodes one encoded outstanding decision; anything else is not a decision. */
export const readOutstandingDecision = (value: Schema.Json): OutstandingDecision | undefined => {
  if (!isJsonObject(value)) return undefined

  const decoded = Schema.decodeUnknownOption(OutstandingDecisionSchema)(value)

  if (Option.isNone(decoded)) return undefined

  return { requestId: decoded.value.requestId, kind: decoded.value.kind, raw: value }
}

/** The `tools/call` params envelope. */
const decodeToolCallParams = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.NonEmptyString,
    arguments: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
    _meta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  }),
  strictArgumentOptions,
)

export interface ToolCallParams {
  readonly name: string
  readonly callArguments: Schema.Json
}

export const readToolCallParams = (value: Schema.Json): ToolCallParams | undefined => {
  if (!isJsonObject(value)) return undefined

  const decoded = decodeToolCallParams(value)

  if (Option.isNone(decoded)) return undefined

  return { name: decoded.value.name, callArguments: decoded.value.arguments ?? {} }
}

/** The delivery field of session_stream arguments. */
const StreamArgumentsSchema = Schema.Struct({
  delivery: Schema.optionalKey(Schema.Literals(["detach", "block"])),
})

export const readStreamDelivery = (value: Schema.Json): "detach" | "block" | undefined => {
  if (!isJsonObject(value)) return undefined

  const decoded = Schema.decodeUnknownOption(StreamArgumentsSchema)(value)

  if (Option.isNone(decoded)) return undefined

  return decoded.value.delivery
}
