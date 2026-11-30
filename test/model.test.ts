import { afterEach, expect, test } from "bun:test"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { AcpConnection } from "../src/acp.js"
import { ID, VibeAcpModel } from "../src/model.js"
import { flatten } from "../src/flatten.js"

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
