import { VibeAcpModel } from "../src/model.js"
import { connect, shutdown } from "../src/agent.js"

const model = new VibeAcpModel("mistral-medium-3.5")
const result = await model.doGenerate({
  prompt: [{ role: "user", content: [{ type: "text", text: "Antworte nur mit dem Wort: ok" }] }],
  providerOptions: { "mistral-vibe-acp": { thinking: "off" } } as never,
})
console.log("content:", JSON.stringify(result.content))
console.log("finishReason:", JSON.stringify(result.finishReason))
console.log("usage:", JSON.stringify(result.usage))
shutdown()
