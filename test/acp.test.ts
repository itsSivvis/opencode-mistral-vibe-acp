import { afterEach, expect, test } from "bun:test"
import { AcpConnection } from "../src/acp.js"

const open: AcpConnection[] = []
const agent = (env: Record<string, string> = {}) => {
  const connection = new AcpConnection(process.execPath, [`${import.meta.dir}/mock-agent.ts`], {
    ...process.env,
    ...env,
  })
  open.push(connection)
  return connection
}

afterEach(() => {
  for (const connection of open.splice(0)) connection.kill()
})

test("performs the ACP initialize handshake", async () => {
  const connection = agent()
  const initialized = await connection.start()
  expect(initialized.protocolVersion).toBe(1)
  expect(initialized.agentInfo.version).toBe("3.1.0-test")
  expect(initialized.promptCapabilities.image).toBe(true)
})

test("creates sessions and reports the config options", async () => {
  const connection = agent()
  await connection.start()
  const session = await connection.sessionNew("/tmp")
  expect(session.sessionId).toBe("s-1")
  expect(session.configOptions?.map((option) => option.id)).toEqual(["mode", "model", "thinking"])
})

test("streams reasoning and text chunks and settles with usage", async () => {
  const connection = agent()
  await connection.start()
  const session = await connection.sessionNew("/tmp")
  const updates: string[] = []
  const result = await connection.prompt(session.sessionId, [{ type: "text", text: "Hi" }], (update) => {
    if (update.type === "text" || update.type === "reasoning") updates.push(update.text)
  })
  expect(updates).toEqual(["Think", "Hallo ", "🌍"])
  expect(result).toEqual({
    stopReason: "end_turn",
    usage: { totalTokens: 15, inputTokens: 10, outputTokens: 5, cachedReadTokens: 4 },
  })
})

test("denies permission requests and continues afterwards", async () => {
  const connection = agent({ MOCK_PERMISSION: "1" })
  await connection.start()
  const session = await connection.sessionNew("/tmp")
  const text: string[] = []
  await connection.prompt(session.sessionId, [{ type: "text", text: "Hi" }], (update) => {
    if (update.type === "text") text.push(update.text)
  })
  expect(text.join("")).toContain("denied-ok")
})

test("rejects pending requests when the agent exits", async () => {
  const connection = agent({ MOCK_CRASH: "1" })
  await connection.start()
  const session = await connection.sessionNew("/tmp")
  expect(connection.prompt(session.sessionId, [{ type: "text", text: "Hi" }], () => {})).rejects.toThrow(
    "Mistral Vibe ACP stopped",
  )
})

test("cancel settles an open turn", async () => {
  const connection = agent({ MOCK_SLOW: "1" })
  await connection.start()
  const session = await connection.sessionNew("/tmp")
  const pending = connection.prompt(session.sessionId, [{ type: "text", text: "Hi" }], () => {})
  await Bun.sleep(100)
  await connection.cancel(session.sessionId)
  expect((await pending).stopReason).toBe("cancelled")
})

test("agent errors carry their message", async () => {
  const connection = agent({ MOCK_ERROR: "1" })
  await connection.start()
  const session = await connection.sessionNew("/tmp")
  expect(connection.prompt(session.sessionId, [{ type: "text", text: "Hi" }], () => {})).rejects.toThrow("vibe --setup")
})
