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

test("probe discovers per-model thinking levels and restores the active model", async () => {
  const { probe } = await import("../src/agent.js")
  const { Catalog } = await import("../src/catalog.js")
  const connection = agent()
  await connection.start()
  const catalog = Catalog.parse(await probe(connection, new AbortController().signal))
  expect(catalog.models).toMatchObject([
    {
      id: "mistral-medium-3.5",
      name: "Mistral Medium 3.5",
      description: "mistral-vibe-cli-latest",
      thinking: [
        { id: "off", name: "Off" },
        { id: "high", name: "High" },
      ],
    },
    {
      id: "deepseek-v4-1-flash-1017",
      name: "DeepSeek V4.1 Flash (Mistral Hosted)",
      thinking: [
        { id: "none", name: "None" },
        { id: "low", name: "Low" },
        { id: "high", name: "High" },
        { id: "xhigh", name: "Xhigh" },
        { id: "max", name: "Max" },
      ],
    },
  ])
  // The probe must have switched the session back to the user's active model,
  // because the selection persists in Vibe's user configuration.
  const after = await connection.sessionNew("/tmp")
  expect(after.configOptions?.find((option) => option.id === "model")?.currentValue).toBe("mistral-medium-3.5")
  await connection.closeSession(after.sessionId)
})
