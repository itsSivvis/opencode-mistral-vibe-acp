// Opt-in: three real model calls via vibe-acp. Pass the current Vibe model alias.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { shutdown } from "../src/agent.js"
import { VibeAcpModel } from "../src/model.js"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"

const model = new VibeAcpModel(process.argv[2] ?? "mistral-medium-3.5")
const request: LanguageModelV3CallOptions = {
  prompt: [
    {
      role: "user",
      content: [{ type: "text", text: "Use lookup to retrieve the code for blue, then tell me the code." }],
    },
  ],
  tools: [
    {
      type: "function",
      name: "lookup",
      description: "Return the code for a color",
      inputSchema: {
        type: "object",
        properties: { color: { type: "string" } },
        required: ["color"],
      },
    },
  ],
}
try {
  const first = await model.doGenerate(request)
  const call = first.content.find((part) => part.type === "tool-call")
  assert.equal(first.finishReason.unified, "tool-calls")
  assert(call && call.toolName === "lookup" && JSON.parse(call.input).color === "blue")
  const code = randomUUID()
  request.prompt.push(
    { role: "assistant", content: [{ ...call, input: JSON.parse(call.input) }] },
    { role: "tool", content: [{ ...call, type: "tool-result", output: { type: "text", value: code } }] },
  )
  const next = await model.doGenerate(request)
  assert.equal(next.finishReason.unified, "stop")
  assert(next.content.some((part) => part.type === "text" && part.text.includes(code)))
  request.prompt.push(
    { role: "assistant", content: [{ type: "text", text: code }] },
    { role: "user", content: [{ type: "text", text: "Now look up green and red. Request both lookups together." }] },
  )
  const followup = await model.doGenerate(request)
  assert.equal(followup.finishReason.unified, "tool-calls")
  const calls = followup.content.filter((part) => part.type === "tool-call")
  assert.deepEqual(calls.map((c) => [c.toolName, JSON.parse(c.input).color]).sort(), [
    ["lookup", "green"],
    ["lookup", "red"],
  ])
  assert.equal(new Set([call.toolCallId, ...calls.map((c) => c.toolCallId)]).size, 3)
  console.log("ACP round trip passed: result consumed, then two new calls with tool history present")
} finally {
  shutdown()
}
