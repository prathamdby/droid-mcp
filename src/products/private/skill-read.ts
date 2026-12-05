import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

import {
  InvalidInput,
  TargetUnavailable,
  argumentJsonSchema,
  strictArgumentOptions,
} from "../../capabilities/index.ts"
import type { BoundOperation, Capabilities } from "../../capabilities/index.ts"
import { ReleasePayload, releasedJson } from "../../disclosure/index.ts"
import { CURRENT_GUIDE_EDITION, ROOT_PART, TOPICS, partOfTopic } from "../../guidance/index.ts"
import type { Guidance } from "../../guidance/index.ts"

const argumentsCodec = Schema.Struct({ topic: Schema.optionalKey(Schema.Literals(TOPICS)) })
const decodeArguments = Schema.decodeUnknownOption(argumentsCodec, strictArgumentOptions)

export const bindSkillRead = (
  capabilities: Capabilities["Service"],
  guidance: Guidance["Service"],
): BoundOperation =>
  capabilities.bind({
    facts: {
      id: "skill_read",
      family: "skill",
      description:
        "Read the Droid overview or a focused guide topic. Read the overview with no arguments before a gated operation.",
      inputSchema: argumentJsonSchema(argumentsCodec),
      effect: "read",
      replay: "safe_read",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    decode: (input) =>
      Option.match(decodeArguments(input), {
        onNone: () =>
          Effect.fail(
            new InvalidInput({
              message:
                "skill_read takes no arguments for the overview or a topic: " + TOPICS.join(", "),
            }),
          ),
        onSome: Effect.succeed,
      }),
    target: () => ({ kind: "system", id: "guidance" }),
    demand: () => ({ effect: "read", operation: "skill_read" }),
    perform: (_grant, { topic }) =>
      Effect.gen(function* () {
        const part = topic === undefined ? ROOT_PART : partOfTopic(topic)
        const doc = yield* guidance.document(CURRENT_GUIDE_EDITION, part)

        return doc
      }).pipe(
        Effect.mapError(
          () => new TargetUnavailable({ message: "the guide document is unavailable" }),
        ),
      ),
    classify: (_input, doc) => ({
      payload: ReleasePayload.JsonValue({
        value: { uri: "skill://droid/" + doc.part, markdown: doc.content },
      }),
    }),
    afterRelease: (who, doc, released) => {
      if (!doc.isRoot) return Effect.void

      const content = Option.flatMap(
        releasedJson(released),
        Schema.decodeUnknownOption(Schema.Struct({ markdown: Schema.String })),
      )

      return Option.isSome(content) && content.value.markdown === doc.content
        ? Effect.ignore(guidance.recordDelivery(who.conversation, doc))
        : Effect.void
    },
  })
