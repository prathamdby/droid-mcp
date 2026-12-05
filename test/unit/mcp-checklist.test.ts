import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { PassThrough } from "node:stream"

import { Effect, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { trustedEvidence } from "../../src/caller/index.ts"
import type { McpEndpoint, McpReply } from "../../src/mcp/index.ts"
import { parseCliArgs, stdioServer } from "../../src/products/index.ts"
import { assemblePipeline } from "../../src/products/private/assembly.ts"
import { buildMcp } from "../../src/products/private/rpc.ts"
import type { AssemblyOptions } from "../../src/products/private/types.ts"
import { startFakeContextApi } from "../support/fake-context-api.ts"
import { startFakeDaemon } from "../support/fake-daemon.ts"
import type { ScriptedReply } from "../support/fake-daemon.ts"
import { startFakeFactoryApi } from "../support/fake-factory-api.ts"

const record = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))
const records = Schema.decodeUnknownSync(Schema.Array(Schema.Record(Schema.String, Schema.Json)))
const string = Schema.decodeUnknownSync(Schema.String)
const parseJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

const result = (reply: McpReply) => {
  if (reply.kind !== "result") throw new Error("expected result: " + JSON.stringify(reply))

  return record(reply.result)
}

const failure = (reply: McpReply) => {
  if (reply.kind === "error") return record(reply.data)

  const envelope = result(reply)

  expect(envelope.isError).toBe(true)

  return record(parseJson(string(records(envelope.content)[0]?.text)))
}

const payload = (reply: McpReply) => {
  const envelope = result(reply)

  expect(envelope.isError).not.toBe(true)

  return record(envelope.structuredContent)
}

const frame = (endpoint: McpEndpoint, method: string, params: Schema.Json = {}) =>
  endpoint.receive({ kind: "request", id: 1, method, params })

const send = (endpoint: McpEndpoint, method: string, params?: Schema.Json) =>
  Effect.runPromise(frame(endpoint, method, params))

const direct = (endpoint: McpEndpoint, name: string, args: Schema.Json = {}) =>
  send(endpoint, "tools/call", { name, arguments: args })

const dispatch = (endpoint: McpEndpoint, name: string, args: Schema.Json = {}) =>
  direct(endpoint, "tool_call", { name, arguments: args })

let sandbox: string
const cleanups: Array<() => Promise<void>> = []

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "mcp-checklist-")))
})

afterEach(async () => {
  try {
    for (const close of cleanups.splice(0).reverse()) await close()
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

const launch = async (overrides: AssemblyOptions = {}) => {
  const options = { includeDaemon: false, workspaceRoots: [sandbox], ...overrides }
  const assembly = await assemblePipeline(options)

  cleanups.push(assembly.close)

  const api = await buildMcp(assembly, options)

  const endpointFor = (principal: string, supportsSubscriptions = false) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const caller = yield* assembly.callers.admit(Option.getOrThrow(trustedEvidence(principal)))
        const scope = yield* assembly.callers.conversation(caller)

        return yield* api.bind(assembly.view, caller, scope, {
          supportsForms: false,
          supportsSubscriptions,
        })
      }),
    )

  return { endpointFor, endpoint: await endpointFor("alice") }
}

const inventory = async (endpoint: McpEndpoint) =>
  records(result(await send(endpoint, "tools/list")).tools)

const CREDENTIAL = "checklist-factory-credential"

const upstreams = async () => {
  const factory = await startFakeFactoryApi()

  cleanups.push(factory.close)

  const context = await startFakeContextApi()

  cleanups.push(context.close)

  const daemon = await startFakeDaemon(join(sandbox, "daemon.sock"), {
    onRequest: ({ method }): ScriptedReply => {
      if (method === "daemon.authenticate")
        return { result: { userId: "fixture", orgId: "fixture" } }

      if (method === "daemon.delete_cron") return { result: { deleted: true } }

      return { error: { code: -32601, message: "not supported" } }
    },
  })

  cleanups.push(daemon.close)

  const options: AssemblyOptions = {
    includeDaemon: true,
    daemonEndpoint: { socketPath: daemon.socketPath },
    daemonAuth: { apiKey: CREDENTIAL },
    factoryApiKey: CREDENTIAL,
    factoryBaseUrl: factory.baseUrl,
    contextBaseUrl: context.baseUrl,
  }

  return { options, factory, context, daemon }
}

describe("good MCP server wire checklist", () => {
  it("fits purpose-first rules and honest discovery in every provider and policy combination", async () => {
    // Items 1–3, 5, 8–10, 19. No operation contacts these placeholder origins.
    for (const profile of ["compact", "full"] as const) {
      for (const readOnly of [false, true]) {
        for (const guidanceRequired of [false, true]) {
          for (let bits = 0; bits < 8; bits += 1) {
            const { endpoint } = await launch({
              profile,
              readOnly,
              guidanceRequired,
              includeDaemon: (bits & 1) !== 0,
              factoryBaseUrl: (bits & 2) === 0 ? undefined : "https://factory.example.invalid",
              contextBaseUrl: (bits & 4) === 0 ? undefined : "https://context.example.invalid",
            })

            const instructions = string(result(await send(endpoint, "initialize")).instructions)
            const tools = await inventory(endpoint)

            expect(JSON.stringify(instructions).length).toBeLessThan(2_000)
            expect(instructions).toMatch(
              /^Use Droid MCP to run and observe Factory Droid coding sessions in approved local workspaces/,
            )
            expect(instructions).toContain("Keep IDs separate")
            expect(instructions).toContain("result_read")
            const topics = "session-loop, prompts, delegation, tool-families"

            if (guidanceRequired) {
              const families = [
                "session_*",
                ...((bits & 1) !== 0 ? ["daemon_*", "droid_*"] : []),
                ...((bits & 2) !== 0 ? ["rest_*"] : []),
              ]

              const guidance =
                /Call skill_read with no topic first before (.+?) operations that require guidance;/.exec(
                  instructions,
                )

              expect(guidance?.[1]?.split(", ").sort()).toEqual(families.sort())
              expect(instructions).toContain("pass topic (" + topics + ") for focused guides.")
            } else {
              expect(instructions).toContain(
                "Call skill_read (optional topic: " +
                  topics +
                  ") for workflow guidance; the receipt gate is disabled.",
              )
              expect(instructions).not.toContain("with no topic first")
            }

            expect(instructions.includes("confirmToken")).toBe(!readOnly)
            expect(instructions.includes("read-only")).toBe(readOnly)

            if (readOnly) {
              const guide = string(payload(await direct(endpoint, "skill_read")).markdown)

              expect(guide).toContain("This server is read-only")
              expect(guide).not.toContain("session_create")
              expect(guide).not.toContain("confirmToken")
            }

            const listed = new Map(tools.map((tool) => [string(tool.name), tool]))

            expect(listed.has("result_read")).toBe(true)

            for (const name of [
              "daemon_load_session",
              "droid_load_session",
              "daemon_add_user_message",
              "daemon_resolve_queued_user_message",
              "droid_resolve_queued_user_message",
              "daemon_run_automation",
              "daemon_dispatch_automation_run",
            ])
              expect(listed.has(name), name).toBe(false)

            for (const tool of tools) {
              expect(tool.description).not.toMatch(/^Daemon operation /)
              expect(record(tool.annotations)).toMatchObject({
                readOnlyHint: readOnly ? true : expect.any(Boolean),
                destructiveHint: expect.any(Boolean),
                idempotentHint: expect.any(Boolean),
                openWorldHint: expect.any(Boolean),
              })
            }

            const starters: Array<string> = []

            if (profile === "compact") starters.push("tools_search", "tool_call")

            if (!readOnly) starters.push("session_create")

            if (profile === "full" && !readOnly) {
              starters.push("session_run")

              if ((bits & 1) !== 0) starters.push("daemon_initialize_session")

              if ((bits & 2) !== 0) starters.push("rest_create_remote_session")
            }

            for (const name of starters) {
              const tool = listed.get(name)

              expect(tool, name).toBeDefined()

              if (tool !== undefined && guidanceRequired) {
                expect(string(tool.description).split(". ").slice(0, 2).join(". ")).toContain(
                  "skill_read",
                )
              }
            }

            if (profile === "full" && !readOnly && (bits & 4) !== 0) {
              const contexts = tools.filter((tool) => string(tool.name).startsWith("context_"))

              expect(contexts).toHaveLength(18)
              expect(
                contexts.every((tool) => record(tool.annotations).openWorldHint === true),
              ).toBe(true)
              expect(record(listed.get("context_create_document")?.inputSchema).required).toEqual([
                "spaceId",
                "path",
              ])
            }

            await Effect.runPromise(endpoint.close())
            await cleanups.pop()?.()
          }
        }
      }
    }
  }, 30_000)

  it("binds confirmation to the caller, operation, exact arguments, deadline, and latest preview", async () => {
    // Items 4 and 12. Each first call stops before mutation.
    const peer = await upstreams()
    const { endpoint, endpointFor } = await launch({ ...peer.options, guidanceRequired: false })
    const other = await endpointFor("bob")

    const operands = [
      {
        name: "rest_create_computer",
        args: { name: "checklist-computer" },
        count: () => peer.factory.requests.length,
      },
      {
        name: "context_create_space",
        args: { name: "checklist-space", accessScope: "organization" },
        count: () => peer.context.requests.length,
      },
      {
        name: "daemon_delete_cron",
        args: { cronId: "fixture-cron" },
        count: () =>
          peer.daemon.requests.filter(({ method }) => method === "daemon.delete_cron").length,
      },
    ] as const

    for (const { name, args, count } of operands) {
      const before = count()
      const preview = payload(await dispatch(endpoint, name, args))
      const confirmToken = string(preview.confirmToken)

      expect(preview.preview).toBe(true)
      expect(count()).toBe(before)
      expect(failure(await dispatch(other, name, { ...args, confirmToken })).code).toBe(
        "confirmation_invalid",
      )
      expect(count()).toBe(before)
      expect(result(await dispatch(endpoint, name, { ...args, confirmToken })).isError).not.toBe(
        true,
      )
      expect(count()).toBe(before + 1)
      expect(failure(await dispatch(endpoint, name, { ...args, confirmToken })).code).toBe(
        "confirmation_invalid",
      )
      expect(count()).toBe(before + 1)
    }

    const name = "rest_create_computer"
    const args = { name: "no-dispatch" }
    const before = peer.factory.requests.length

    const older = string(payload(await dispatch(endpoint, name, args)).confirmToken)
    const current = string(payload(await dispatch(endpoint, name, args)).confirmToken)

    expect(failure(await dispatch(endpoint, name, { ...args, confirmToken: older })).code).toBe(
      "confirmation_invalid",
    )
    expect(
      failure(await dispatch(endpoint, name, { name: "modified", confirmToken: current })).code,
    ).toBe("confirmation_invalid")
    const computer = { computerId: "fixture-computer" }
    const deletion = payload(await dispatch(endpoint, "rest_delete_computer", computer))
    const refresh = payload(await dispatch(endpoint, "rest_refresh_computer", computer))

    expect(refresh.preview).toBe(true)
    expect(
      failure(
        await dispatch(endpoint, "rest_refresh_computer", {
          ...computer,
          confirmToken: deletion.confirmToken,
        }),
      ),
    ).toMatchObject({ code: "confirmation_invalid" })
    expect(peer.factory.requests).toHaveLength(before)

    await Effect.runPromise(
      Effect.gen(function* () {
        const request = (accepts: Schema.Json) =>
          frame(endpoint, "tools/call", {
            name: "tool_call",
            arguments: { name, arguments: accepts },
          })

        const offer = yield* request(args)

        yield* TestClock.adjust("5 minutes")

        const denied = yield* request({
          ...args,
          confirmToken: string(payload(offer).confirmToken),
        })

        expect(failure(denied).code).toBe("confirmation_invalid")
      }).pipe(Effect.provide(TestClock.layer())),
    )

    const chained = await direct(endpoint, "batch", {
      steps: [
        { id: "offer", name, arguments: args },
        { name, arguments: { ...args, confirmToken: { $from: "offer", path: "/confirmToken" } } },
      ],
    })

    expect(failure(chained).code).toBe("invalid_reference")
    expect(peer.factory.requests).toHaveLength(before)
  })

  it.each(["compact", "full"] as const)(
    "recovers large admitted reads in read-only %s",
    async (profile) => {
      // Item 6. Reading a continuation never re-executes the provider.
      const peer = await upstreams()

      peer.factory.route("GET /api/v0/computers", () => ({ json: { sample: "Q".repeat(24_000) } }))

      const { endpoint } = await launch({
        ...peer.options,
        profile,
        readOnly: true,
        guidanceRequired: false,
      })

      const call = profile === "full" ? direct : dispatch
      const truncated = payload(await call(endpoint, "rest_list_computers"))

      expect(truncated.truncated).toBe(true)

      const page = payload(
        await direct(endpoint, "result_read", { ref: truncated.ref, length: 256 }),
      )

      expect(page.chunk).toEqual(expect.stringContaining("QQQ"))
      expect(peer.factory.requests).toHaveLength(1)
      expect(failure(await call(endpoint, "rest_create_computer", { name: "refused" })).code).toBe(
        "unknown_operation",
      )
      expect(peer.factory.requests).toHaveLength(1)
    },
  )

  it.each(["compact", "full"] as const)(
    "refuses drifted arguments and removed names in %s",
    async (profile) => {
      // Items 7, 9, 11 and 16.
      const peer = await upstreams()
      const { endpoint } = await launch({ ...peer.options, profile, guidanceRequired: false })
      const call = profile === "full" ? direct : dispatch

      const available =
        profile === "full"
          ? await inventory(endpoint)
          : records(
              payload(
                await direct(endpoint, "tools_describe", {
                  names: ["rest_create_remote_session", "context_create_document"],
                }),
              ).tools,
            )

      const hosted = available.find((tool) => tool.name === "rest_create_remote_session")
      const context = available.find((tool) => tool.name === "context_create_document")

      expect(hosted?.inputSchema).toMatchObject({
        required: ["body"],
        properties: { body: { additionalProperties: false, required: ["computerId"] } },
      })
      expect(context?.inputSchema).toMatchObject({
        additionalProperties: false,
        required: ["spaceId", "path"],
      })

      const invalid: ReadonlyArray<readonly [string, Schema.Json]> = [
        ["rest_create_computer", { name: "invalid", extra: true }],
        ["rest_create_remote_session", { body: { computerId: "hosted", extra: true } }],
        ["context_list_spaces", { limit: "3" }],
        ["context_create_document", { spaceId: "fixture" }],
        ["rest_create_remote_session", { body: {} }],
        ["daemon_list_models", { unexpected: true }],
        ["session_create", { cwd: sandbox, autonomyLevel: "off", restrictToolIds: [] }],
        ["server_info", null],
      ]

      for (const [name, args] of invalid) {
        expect(failure(await call(endpoint, name, args)).code).toBe("invalid_arguments")
      }

      for (const [name, hint] of [
        ["droid_list_skills", "daemon_list_skills"],
        ["droid_list_tools", "no replacement is installed"],
        ["droid_list_mcp_tools", "daemon_list_mcp_tools"],
        ["droid_list_mcp_registry", "daemon_list_mcp_registry"],
      ] as const) {
        const reply = failure(await direct(endpoint, name))

        expect(reply.code).toBe("unknown_operation")
        expect(reply.message).toEqual(expect.stringContaining(hint))

        if (profile === "full")
          expect(reply.message).not.toEqual(expect.stringContaining("tools_search"))
      }

      const missing = failure(await direct(endpoint, "unknown-".repeat(400)))

      expect(string(missing.message).length).toBeLessThan(180)
      expect(peer.factory.requests).toHaveLength(0)
      expect(peer.context.requests).toHaveLength(0)
      expect(peer.daemon.requests).toHaveLength(0)
    },
  )

  it("fails closed on odd read-only configuration and never spawns a daemon for reads", async () => {
    for (const value of ["yes", "on", "2", "enabled", "maybe", " 1 "]) {
      expect(() => parseCliArgs([], { DROID_MCP_READ_ONLY: value })).toThrow()
    }

    const marker = join(sandbox, "spawned")

    const { endpoint } = await launch({
      readOnly: true,
      guidanceRequired: false,
      includeDaemon: true,
      daemonEndpoint: { socketPath: join(sandbox, "missing.sock") },
      daemonSpawn: {
        command: process.execPath,
        args: ["-e", "require('node:fs').writeFileSync(process.argv[1], '')", marker],
      },
    })

    expect(failure(await dispatch(endpoint, "daemon_list_models")).code).toBe("target_unavailable")
    expect(
      failure(await direct(endpoint, "session_create", { cwd: sandbox, autonomyLevel: "off" }))
        .code,
    ).toBe("unknown_operation")
    expect(existsSync(marker)).toBe(false)
  })

  it("fails safely on protected hosted bytes, clipped errors, and missing resources", async () => {
    // Items 14 and 16.
    const peer = await upstreams()

    peer.factory.route("GET /api/v0/wiki/{wikiRunId}/export", () => ({
      contentType: "application/zip",
      bytes: new TextEncoder().encode(CREDENTIAL),
    }))

    peer.factory.failNext("GET /api/v0/computers", 400, { detail: "z".repeat(498) + CREDENTIAL })

    const { endpoint } = await launch({ ...peer.options, guidanceRequired: false })
    const binary = await dispatch(endpoint, "rest_export_wiki_run", { wikiRunId: "fixture" })
    const oversized = await dispatch(endpoint, "rest_list_computers")
    const unsupported = failure(await dispatch(endpoint, "daemon_list_models"))

    expect(result(binary).isError).toBe(true)
    expect(JSON.stringify(binary)).not.toContain(Buffer.from(CREDENTIAL).toString("base64"))
    expect(string(failure(oversized).message)).not.toContain("zzzz")
    expect(unsupported).toMatchObject({
      code: "daemon_method_unsupported",
      message: expect.stringMatching(
        /^daemon method daemon\.list_models is unsupported in protocol \d+(?:\.\d+)*$/,
      ),
    })

    for (const suffix of ["", "/events/0"]) {
      const reply = await send(endpoint, "resources/read", {
        uri: "droid://sessions/missing" + suffix,
      })

      expect(reply.kind).toBe("error")
      expect(failure(reply).code).toBe("session_not_found")
    }

    const batch = result(
      await direct(endpoint, "batch", {
        steps: [{ name: "session_list" }, { name: "not-installed" }],
      }),
    )

    expect(batch).toMatchObject({
      isError: true,
      structuredContent: {
        completed: 1,
        failed: 1,
        steps: [{ status: "ok", result: { sessions: [] } }, { status: "failed" }],
      },
    })
  })

  it("serves identical topics and records only a complete overview delivery", async () => {
    // Item 18. Truncating or selecting the root must not acknowledge it.
    const { endpoint, endpointFor } = await launch()

    const calls = [
      { topic: "session-loop", part: "references/session-loop.md" },
      { topic: "prompts", part: "references/prompts.md" },
      { topic: "delegation", part: "references/delegation.md" },
      { topic: "tool-families", part: "references/tool-families.md" },
    ] as const

    expect(failure(await direct(endpoint, "session_list")).code).toBe("guidance_required")

    const root = payload(await direct(endpoint, "skill_read"))

    expect(payload(await direct(endpoint, "session_list"))).toEqual({ sessions: [] })

    const overview = result(await send(endpoint, "resources/read", { uri: root.uri }))

    expect(records(overview.contents)[0]?.text).toBe(root.markdown)

    const skills = result(await send(endpoint, "skills/get", { uri: root.uri }))
    const listed = new Set((await inventory(endpoint)).map((tool) => string(tool.name)))

    expect(skills.content).toBe(root.markdown)

    for (const match of string(root.markdown).matchAll(
      /`((?:session|skill|server|tools|tool|result)_[a-z_]+)`/g,
    )) {
      expect(listed.has(match[1] ?? ""), match[1]).toBe(true)
    }

    for (const { topic, part } of calls) {
      const guide = payload(await direct(endpoint, "skill_read", { topic }))
      const resource = result(await send(endpoint, "resources/read", { uri: guide.uri }))

      expect(guide.uri).toBe("skill://droid/" + part)
      expect(records(resource.contents)[0]?.text).toBe(guide.markdown)
      expect(records(skills.files).find((doc) => doc.uri === guide.uri)?.content).toBe(
        guide.markdown,
      )

      for (const match of string(guide.markdown).matchAll(
        /`((?:session|skill|server|tools|tool|result)_[a-z_]+)`/g,
      )) {
        expect(listed.has(match[1] ?? ""), match[1]).toBe(true)
      }
    }

    const fresh = await endpointFor("fresh")

    const partial = await direct(fresh, "tool_call", { name: "skill_read", select: "/uri" })

    expect(result(partial).isError).not.toBe(true)
    expect(failure(await direct(fresh, "session_list")).code).toBe("guidance_required")

    const truncated = payload(
      await direct(fresh, "tool_call", { name: "skill_read", maxBytes: 1_024 }),
    )

    expect(truncated.truncated).toBe(true)
    expect(failure(await direct(fresh, "session_list")).code).toBe("guidance_required")
    expect(payload(await dispatch(fresh, "skill_read")).markdown).toBe(root.markdown)
    expect(payload(await direct(fresh, "session_list"))).toEqual({ sessions: [] })
    expect(failure(await direct(fresh, "skill_read", { topic: "missing" })).message).toEqual(
      expect.stringContaining("session-loop"),
    )
  })

  it("delivers stdio resource updates only for a valid active subscription", async () => {
    // Item 20. Exercise the carrier, not only the endpoint primitive.
    const input = new PassThrough()
    const output = new PassThrough()
    const lines = createInterface({ input: output, terminal: false })
    const frames = lines[Symbol.asyncIterator]()
    const droidArgs = [join(import.meta.dirname, "../support/fake-droid-exec.mjs")]

    const server = await stdioServer({
      input,
      output,
      includeDaemon: false,
      guidanceRequired: false,
      workspaceRoots: [sandbox],
      droidPath: process.execPath,
      droidArgs,
    })

    const notices: Array<Schema.Json> = []
    let sequence = 0

    const next = async () => {
      const line = await frames.next()

      if (line.done) throw new Error("stdio closed before reply")

      return record(parseJson(line.value))
    }

    const request = async (method: string, params: Schema.Json = {}) => {
      const id = ++sequence

      input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")

      for (;;) {
        const reply = await next()

        if (reply.id === id) return reply

        notices.push(reply)
      }
    }

    const waitForNotice = async () => {
      if (notices.length === 0) notices.push(await next())
    }

    try {
      const initialize = record((await request("initialize")).result)

      expect(record(record(initialize.capabilities).resources).subscribe).toBe(true)

      const invalid = await request("resources/subscribe", { uri: "droid://sessions/missing" })

      expect(record(record(invalid.error).data).code).toBe("session_not_found")

      const created = await request("tools/call", {
        name: "session_create",
        arguments: { cwd: sandbox, autonomyLevel: "off" },
      })

      const sessionId = string(record(record(created.result).structuredContent).sessionId)
      const uri = "droid://sessions/" + sessionId

      await request("ping")
      expect(notices).toEqual([])
      expect((await request("resources/subscribe", { uri })).error).toBeUndefined()

      await request("tools/call", {
        name: "session_stream",
        arguments: { sessionId, prompt: "hello", waitMs: 2_000 },
      })
      await waitForNotice()

      expect(notices).toContainEqual({
        jsonrpc: "2.0",
        method: "notifications/resources/updated",
        params: { uri },
      })

      expect((await request("resources/unsubscribe", { uri })).error).toBeUndefined()
      notices.length = 0

      expect(
        (await request("resources/subscribe", { uri: "droid://sessions" })).error,
      ).toBeUndefined()

      await request("tools/call", { name: "session_close", arguments: { sessionId } })
      await request("tools/call", {
        name: "session_create",
        arguments: { cwd: sandbox, autonomyLevel: "off" },
      })

      while (notices.length < 2) notices.push(await next())

      expect(notices).toHaveLength(2)
      expect(
        notices.every((notice) => record(record(notice).params).uri === "droid://sessions"),
      ).toBe(true)
    } finally {
      await server.close()
      lines.close()
      input.destroy()
      output.destroy()
    }
  })

  it("uses the filtered roster for guide backend notes", async () => {
    const { endpoint } = await launch({
      includeDaemon: true,
      daemonEndpoint: { host: "daemon.example.invalid" },
      daemonServedMethods: new Set(["daemon.list_files"]),
    })

    const overview = payload(await direct(endpoint, "skill_read"))

    expect(overview.markdown).toEqual(expect.stringContaining("Daemon tools are not installed."))
    expect(payload(await direct(endpoint, "server_info")).providerKinds).toEqual([])
  })

  it("counts canonical calls and removed names without recording arguments or secrets", async () => {
    // Item 22.
    const peer = await upstreams()
    const { endpoint } = await launch({ ...peer.options, guidanceRequired: false })
    const sentinel = "private-request-payload-not-for-metrics"

    await direct(endpoint, "session_list")
    await direct(endpoint, "session_list", { invalid: true })
    await dispatch(endpoint, "rest_create_computer", { name: sentinel })
    await dispatch(endpoint, "daemon_list_models")
    await direct(endpoint, "batch", {
      steps: [{ name: "session_list" }, { name: "droid_list_skills" }],
    })

    const snapshot = payload(await direct(endpoint, "server_info"))
    const metrics = record(snapshot.metrics)

    expect(metrics).toMatchObject({
      sources: { direct: 3, tool_call: 2, batch: 2 },
      operations: {
        session_list: { calls: 3, succeeded: 2, blocked: 1, sources: { direct: 2, batch: 1 } },
        rest_create_computer: { calls: 1, previews: 1 },
        daemon_list_models: { calls: 1, failed: 1 },
      },
      removedNameHits: { droid_list_skills: 1 },
    })
    expect(JSON.stringify(metrics)).not.toContain(sentinel)
    expect(JSON.stringify(metrics)).not.toContain(sandbox)
    expect(JSON.stringify(metrics)).not.toContain(CREDENTIAL)
  })
})
