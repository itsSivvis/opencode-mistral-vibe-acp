/**
 * Minimal ACP mock agent for tests: the wire-level counterpart of vibe-acp.
 *
 * Behavior is selected through the environment:
 * - MOCK_PERMISSION=1  ask one permission request during the first prompt and
 *                      emit a marker chunk after the client denied it
 * - MOCK_VERIFY_CONFIG=1 reflect the session's config values in the reply text
 * - MOCK_STOP          override the prompt stopReason (default "end_turn")
 * - MOCK_SLOW=1        keep the turn open until session/cancel arrives
 * - MOCK_CRASH=1       exit the process during the first prompt
 * - MOCK_ERROR=1       answer the first prompt with a JSON-RPC error
 */
const env = process.env as Record<string, string | undefined>

let nextSession = 0
let nextServerRequest = 1
const config = new Map<string, Map<string, string>>()
const cancelled = new Set<string>()
const permissionReplies = new Map<number, (outcome: unknown) => void>()
let prompts = 0

const send = (message: unknown) => process.stdout.write(JSON.stringify(message) + "\n")
const reply = (id: number, result: unknown) => send({ jsonrpc: "2.0", id, result })
const fail = (id: number, message: string) => send({ jsonrpc: "2.0", id, error: { code: -32000, message } })

const configOptions = (sessionId: string) => {
  const model = config.get(sessionId)?.get("model") ?? "mistral-medium-3.5"
  const thinking =
    model === "mistral-medium-3.5"
      ? [
          { value: "off", name: "Off" },
          { value: "high", name: "High" },
        ]
      : [
          { value: "none", name: "None" },
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "Xhigh" },
          { value: "max", name: "Max" },
        ]
  return [
    {
      id: "mode",
      name: "Session Mode",
      category: "mode",
      type: "select",
      currentValue: "accept-edits",
      options: [
        { value: "ask", name: "Ask" },
        { value: "accept-edits", name: "Accept Edits" },
        { value: "auto-approve", name: "Auto Approve" },
      ],
    },
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: model,
      options: [
        { value: "mistral-medium-3.5", name: "Mistral Medium 3.5", description: "mistral-vibe-cli-latest" },
        { value: "deepseek-v4-1-flash-1017", name: "DeepSeek V4.1 Flash (Mistral Hosted)" },
      ],
    },
    {
      id: "thinking",
      name: "Thinking",
      category: "thinking",
      type: "select",
      currentValue: "high",
      options: thinking,
    },
  ]
}

const update = (sessionId: string, body: Record<string, unknown>) =>
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: body } })

async function handlePrompt(id: number, params: { sessionId?: string; prompt?: { text?: string }[] }) {
  const sessionId = params.sessionId!
  prompts++
  if (env.MOCK_CRASH === "1") {
    await Bun.sleep(20)
    process.exit(1)
  }
  if (env.MOCK_ERROR === "1") return fail(id, "Vibe is not logged in. Run vibe --setup.")
  if (env.MOCK_TOOL) {
    const instructions = params.prompt?.at(-1)?.text ?? ""
    const marker = instructions.match(/^OPENCODE_CALLS_[\w-]+$/m)?.[0]
    if (marker) {
      if (env.MOCK_BAD_BATCH && prompts <= Number(env.MOCK_BAD_BATCH)) {
        const valid = { name: env.MOCK_TOOL, arguments: { path: "must-not-dispatch" } }
        const invalid = prompts === 1 ? { ...valid, name: "unknown" } : { ...valid, arguments: "bad" }
        update(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `${marker}\n${JSON.stringify([valid, invalid])}` },
        })
        return reply(id, { stopReason: "end_turn" })
      }
      if (env.MOCK_FORMAT && (prompts === 1 || env.MOCK_FORMAT === "repeat")) {
        const token = env.MOCK_FORMAT === "typo" ? marker.replace("OPENCODE", "OPEN_CODE") : marker
        for (const text of [
          "Benachrichtigung:",
          token.slice(0, -1),
          token.slice(-1),
          '\n[{"name":"shell","arguments":{"command":"curl -H "Title: Test""}}]',
        ])
          update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
        return reply(id, { stopReason: "end_turn" })
      }
      if (env.MOCK_HISTORY && (prompts === 1 || env.MOCK_HISTORY === "repeat")) {
        for (const text of [
          "Ich prüfe das.[Assis",
          'tant tool call old-id] shell({"command":"bun run test"})\n\n',
          '[Assistant tool call other-id] shell({"command":"bun run typecheck"})',
        ])
          update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
        return reply(id, { stopReason: "end_turn" })
      }
      const call = { name: env.MOCK_TOOL, arguments: { path: "test" } }
      const list = env.MOCK_TOOL_PREFIX ? [call, { ...call, arguments: { path: "test2" } }] : [call]
      for (const chunk of [env.MOCK_TOOL_PREFIX ?? "\n", "OPEN", "CODE_", marker.slice(9), "\n", JSON.stringify(list)])
        update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } })
      return reply(id, { stopReason: env.MOCK_STOP ?? "end_turn" })
    }
  }
  if (env.MOCK_PERMISSION === "1" && prompts === 1) {
    const reply = new Promise<unknown>((resolve) => permissionReplies.set(nextServerRequest, resolve))
    send({
      jsonrpc: "2.0",
      id: nextServerRequest++,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: "tc1", title: "shell", kind: "execute", status: "pending" },
        options: [{ id: "once", name: "Allow once", kind: "allow_once" }],
      },
    })
    const outcome = await reply
    if ((outcome as { outcome?: { outcome?: string } })?.outcome?.outcome !== "cancelled")
      throw new Error("The client did not deny the permission request")
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "denied-ok " },
    })
  }
  update(sessionId, {
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "Think" },
  })
  update(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Hallo " },
  })
  if (env.MOCK_VERIFY_CONFIG === "1") {
    const settings = config.get(sessionId)
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: `[mode=${settings?.get("mode") ?? "?"},model=${settings?.get("model") ?? "?"},thinking=${
          settings?.get("thinking") ?? "?"
        },max_tokens=${settings?.get("max_tokens") ?? "?"}] `,
      },
    })
  }
  if (env.MOCK_SLOW === "1") {
    const deadline = Date.now() + 10_000
    while (!cancelled.has(sessionId) && Date.now() < deadline) await Bun.sleep(20)
    if (cancelled.has(sessionId)) {
      update(sessionId, { sessionUpdate: "usage_update", used: 5, size: 100 })
      return reply(id, {
        stopReason: "cancelled",
        usage: { totalTokens: 6, inputTokens: 5, outputTokens: 1 },
      })
    }
  }
  update(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "🌍" },
  })
  update(sessionId, { sessionUpdate: "usage_update", used: 10, size: 200 })
  reply(id, {
    stopReason: env.MOCK_STOP ?? "end_turn",
    usage: { totalTokens: 15, inputTokens: 10, outputTokens: 5, cachedReadTokens: 4 },
  })
}

function dispatch(message: {
  id?: number
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: unknown
}) {
  if (message.method === undefined) {
    // A reply to a server request we sent (permission request).
    for (const [id, resolve] of permissionReplies)
      if (message.id === id) {
        permissionReplies.delete(id)
        resolve(message.result ?? message.error)
      }
    return
  }
  const { id, method, params } = message
  try {
    if (method === "initialize")
      return reply(id!, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true, embeddedContext: true } },
        authMethods: [{ id: "browser-auth", name: "Sign in through Mistral AI Studio" }],
        agentInfo: { name: "@mistralai/mistral-vibe", title: "Mistral Vibe", version: "3.1.0-test" },
      })
    if (method === "session/new") {
      const sessionId = `s-${++nextSession}`
      config.set(sessionId, new Map())
      return reply(id!, {
        sessionId,
        modes: { currentModeId: "accept-edits" },
        configOptions: configOptions(sessionId),
      })
    }
    if (method === "session/set_config_option") {
      const sessionId = params!.sessionId as string
      config.get(sessionId)?.set(params!.configId as string, params!.value as string)
      return reply(id!, { configOptions: configOptions(sessionId) })
    }
    if (method === "session/prompt") {
      handlePrompt(id!, params as { sessionId?: string }).catch((error: unknown) =>
        fail(id!, error instanceof Error ? error.message : "mock failure"),
      )
      return
    }
    if (method === "session/cancel") {
      cancelled.add(params!.sessionId as string)
      return reply(id!, {})
    }
    if (method === "session/close") return reply(id!, {})
    if (method === "session/list") return reply(id!, { sessions: [] })
    return fail(id!, `Unknown method ${method}`)
  } catch (error) {
    fail(id!, error instanceof Error ? error.message : "mock failure")
  }
}

let buffer = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk: string) => {
  buffer += chunk
  const lines = buffer.split("\n")
  buffer = lines.pop() ?? ""
  for (const line of lines) if (line.trim()) dispatch(JSON.parse(line))
})
