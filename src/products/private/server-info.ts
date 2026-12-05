import * as Effect from "effect/Effect"

import type { AutonomyLevel } from "../../authority/index.ts"
import { decodeEmptyArguments } from "../../capabilities/index.ts"
import type { BoundOperation, Capabilities } from "../../capabilities/index.ts"
import { ReleasePayload } from "../../disclosure/index.ts"
import type { PresentationApi, View } from "../../presentation/index.ts"

export const bindServerInfo = (
  capabilities: Capabilities["Service"],
  maxAutonomy: AutonomyLevel,
  readOnly: boolean,
  readView: () => View,
  metrics: PresentationApi["metrics"],
): BoundOperation =>
  capabilities.bind({
    facts: {
      id: "server_info",
      family: "server",
      description: "Report the active profile, installed operations and autonomy ceiling.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      effect: "read",
      replay: "safe_read",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    decode: decodeEmptyArguments,
    target: () => ({ kind: "system", id: "server" }),
    demand: () => ({ effect: "read", operation: "server_info" }),
    perform: () =>
      Effect.sync(() => {
        const { serverName, profile, toolCount, operationCount, familyCounts, providerKinds } =
          readView()

        return {
          serverName,
          profile,
          toolCount,
          operationCount,
          familyCounts,
          providerKinds,
          maxAutonomy,
          readOnly,
          metrics: metrics(),
        }
      }),
    classify: (_input, value) => ({ payload: ReleasePayload.JsonValue({ value }) }),
  })
