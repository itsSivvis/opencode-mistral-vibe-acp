import { afterEach, expect, test } from "bun:test"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { AcpConnection } from "../src/acp.js"
import { ID, VibeAcpModel } from "../src/model.js"

const open: AcpConnection[] = []

async function fixture(env: Record<string, string> = {}) {
  const connection = new AcpConnection(process.execPath, [`${import.meta.dir}/mock-agent.ts`], {
    ...process.env,
    ...env,
  })
  open.push(connection)
  await connection.start()
  return { connection, model: new VibeAcpModel("mistral-medium-3.5", async () => connection) }
}

afterEach(() => {
  for (const connection of open.splice(0)) connection.kill()
})

const ask: LanguageModelV3CallOptions = { prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }] }
const tools: LanguageModelV3CallOptions["tools"] = [{ type: "function", name: "read", inputSchema: { type: "object" } }]

test("turns fragmented ACP text into an OpenCode tool call, without leaking the wire format", async () => {
  const { model } = await fixture({ MOCK_TOOL: "read" })
  const response = await model.doGenerate({ ...ask, tools, toolChoice: { type: "tool", toolName: "read" } })
  expect(response.finishReason.unified).toBe("tool-calls")
  expect(response.content).toEqual([
    { type: "tool-call", toolName: "read", toolCallId: expect.any(String), input: '{"path":"test"}' },
  ])
  const disabled = await model.doGenerate({ ...ask, tools, toolChoice: { type: "none" } })
  expect(disabled.finishReason.unified).toBe("stop")
})

test("keeps commentary and emits both calls when the marker directly follows a sentence", async () => {
  const text = "Ich prüfe den lokalen Repo-Status und hole zuerst den aktuellen Stand vom Remote."
  const { model } = await fixture({ MOCK_TOOL: "shell", MOCK_TOOL_PREFIX: text })
  const result = await model.doGenerate({ ...ask, tools: [{ ...tools[0]!, name: "shell" }] })
  expect(result.finishReason.unified).toBe("tool-calls")
  expect(result.content).toEqual([
    { type: "text", text },
    ...["test", "test2"].map((path) => ({
      type: "tool-call" as const,
      toolName: "shell",
      toolCallId: expect.any(String),
      input: JSON.stringify({ path }),
    })),
  ])
})

test("rejects unknown calls and never executes a truncated response", async () => {
  const { model } = await fixture({ MOCK_TOOL: "other" })
  await expect(model.doGenerate({ ...ask, tools })).rejects.toThrow("unavailable")
  const limited = await fixture({ MOCK_TOOL: "read", MOCK_STOP: "max_tokens" })
  const result = await limited.model.doGenerate({ ...ask, tools })
  expect(result.finishReason.unified).toBe("length")
  expect(result.content.some((part) => part.type === "tool-call")).toBe(false)
})

test("repairs transcript imitations without forwarding their commands or IDs", async () => {
  const { model } = await fixture({ MOCK_TOOL: "read", MOCK_HISTORY: "once" })
  const result = await model.doGenerate({ ...ask, tools })
  expect(result.content).toEqual([
    { type: "text", text: "Ich prüfe das." },
    { type: "tool-call", toolName: "read", input: '{"path":"test"}', toolCallId: expect.any(String) },
  ])
  expect(result.finishReason.unified).toBe("tool-calls")
})

test("reports a persistent transcript imitation", async () => {
  const { model } = await fixture({ MOCK_TOOL: "read", MOCK_HISTORY: "repeat" })
  await expect(model.doGenerate({ ...ask, tools })).rejects.toThrow("transcript notation")
})

test("repairs unknown names and invalid arguments without dispatching partial batches", async () => {
  const { model } = await fixture({ MOCK_TOOL: "read", MOCK_BAD_BATCH: "2" })
  const response = await model.doGenerate({ ...ask, tools })
  expect(response.content).toEqual([
    { type: "tool-call", toolName: "read", toolCallId: expect.any(String), input: '{"path":"test"}' },
  ])
  expect(response.finishReason.unified).toBe("tool-calls")
})

test("never asks for a fourth attempt even if it would succeed", async () => {
  const { model } = await fixture({ MOCK_TOOL: "read", MOCK_BAD_BATCH: "3" })
  await expect(model.doGenerate({ ...ask, tools })).rejects.toThrow("arguments object")
})

for (const format of ["typo", "invalid-json"]) {
  test(`requests a fresh call on ${format} without emitting broken shell arguments`, async () => {
    const { model } = await fixture({ MOCK_TOOL: "read", MOCK_FORMAT: format })
    const response = await model.doGenerate({ ...ask, tools })
    expect(response.finishReason.unified).toBe("tool-calls")
    expect(response.content).toEqual([
      { type: "text", text: "Benachrichtigung:" },
      { type: "tool-call", toolName: "read", toolCallId: expect.any(String), input: '{"path":"test"}' },
    ])
  })
}

test("fails explicitly if the corrected payload is still invalid JSON", async () => {
  const { model } = await fixture({ MOCK_TOOL: "read", MOCK_FORMAT: "repeat" })
  await expect(model.doGenerate({ ...ask, tools })).rejects.toThrow("invalid JSON")
})

test("maps chunks to reasoning and text with cache usage", async () => {
  const { connection, model } = await fixture()
  const response = await model.doGenerate(ask)
  expect(response.content).toEqual([
    { type: "reasoning", text: "Think" },
    { type: "text", text: "Hallo 🌍" },
  ])
  expect(response.usage.inputTokens).toEqual({ total: 10, noCache: 6, cacheRead: 4, cacheWrite: 0 })
  expect(response.usage.outputTokens).toEqual({ total: 5, text: 5, reasoning: 0 })
  expect(response.finishReason).toEqual({ unified: "stop", raw: "end_turn" })
  expect(connection.alive).toBe(true)
})

test("applies mode, model, thinking and max-token settings to the session", async () => {
  const { model } = await fixture({ MOCK_VERIFY_CONFIG: "1" })
  const response = await model.doGenerate({
    ...ask,
    maxOutputTokens: 100,
    providerOptions: { [ID]: { thinking: "high" } } as LanguageModelV3CallOptions["providerOptions"],
  })
  expect(response.content).toEqual([
    { type: "reasoning", text: "Think" },
    { type: "text", text: "Hallo [mode=ask,model=mistral-medium-3.5,thinking=high,max_tokens=100] 🌍" },
  ])
})

test("maps the max_tokens stop reason to length", async () => {
  const { model } = await fixture({ MOCK_STOP: "max_tokens" })
  const response = await model.doGenerate(ask)
  expect(response.finishReason).toEqual({ unified: "length", raw: "max_tokens" })
})

test("surfaces agent errors", async () => {
  const { model } = await fixture({ MOCK_ERROR: "1" })
  expect(model.doGenerate(ask)).rejects.toThrow("vibe --setup")
})

test("an external abort errors the stream but keeps the agent alive", async () => {
  const { connection, model } = await fixture({ MOCK_SLOW: "1" })
  const abort = new AbortController()
  const { stream } = await model.doStream({ ...ask, abortSignal: abort.signal })
  const reader = stream.getReader()
  await reader.read() // stream-start
  abort.abort()
  expect(reader.read()).rejects.toThrow("aborted")
  await Bun.sleep(100)
  expect(connection.alive).toBe(true)
})

test("a stream cancel stops the turn without an error", async () => {
  const { connection, model } = await fixture({ MOCK_SLOW: "1" })
  const { stream } = await model.doStream(ask)
  const reader = stream.getReader()
  await reader.read() // stream-start
  await reader.cancel() // resolves once the turn finished cancelling
  expect(connection.alive).toBe(true)
  const session = await connection.sessionNew("/tmp") // the agent still works
  expect(session.sessionId).toBe("s-2")
})

test("streams deltas live while the turn runs", async () => {
  const { model } = await fixture()
  const { stream } = await model.doStream(ask)
  const parts: string[] = []
  const reader = stream.getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (value.type === "reasoning-delta" || value.type === "text-delta") parts.push(value.delta)
  }
  expect(parts).toEqual(["Think", "Hallo ", "🌍"])
})
