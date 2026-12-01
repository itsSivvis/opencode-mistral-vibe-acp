import { randomUUID } from "node:crypto"
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider"

type ToolCall = Extract<LanguageModelV3StreamPart, { type: "tool-call" }>
const historyPrefix = "[Assistant tool call "
export class ToolFormatError extends Error {}

/** Stream commentary up to this turn's marker, then collect its tool-call list. */
export function toolTurn({ tools = [], toolChoice }: LanguageModelV3CallOptions) {
  if (toolChoice?.type === "none") return
  const functions = tools
    .filter((t) => t.type === "function")
    .filter((t) => toolChoice?.type !== "tool" || t.name === toolChoice.toolName)
  const required = toolChoice?.type === "tool" || toolChoice?.type === "required"
  if (!functions.length) {
    if (required) throw new Error("Vibe ACP requires an available function for forced tool choice")
    return
  }
  const marker = `OPENCODE_CALLS_${randomUUID()}`
  const misspelled = marker.replace("OPENCODE_", "OPEN_CODE_")
  const markers = [marker, misspelled, historyPrefix]
  const names = new Set(functions.map((t) => t.name))
  let pending = ""
  let collecting: string | undefined
  let emittedText = false
  return {
    instructions: `OpenCode provides the following functions: ${JSON.stringify(functions.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })))}
To request tool execution in OpenCode, write exactly this marker on the first line and a JSON array on the next line, without Markdown, commentary or any other text:
${marker}
[{"name":"FUNCTION_NAME","arguments":{}}]
Use the listed names and schemas. Encode arguments as valid JSON, escaping double quotes inside string values. These functions are supplied by OpenCode via this text protocol, not registered as top-level tools in Vibe. If a function is needed, emit the marked request directly. An unavailable Vibe tool is not an OpenCode denial. Report an OpenCode failure only from the actual returned tool result; respect any denial in that result. Reply in the conversation's language. ${required ? "You must request a function now." : "If no function is needed, reply normally."}`,
    text(chunk: string): string {
      pending += chunk
      if (collecting) return ""
      const match = markers
        .map((token) => ({ token, at: pending.indexOf(token) }))
        .filter(({ at }) => at >= 0)
        .sort((a, b) => a.at - b.at)[0]
      if (match) {
        const { token, at } = match
        collecting = token
        const prefix = pending.slice(0, at)
        pending = pending.slice(at + token.length)
        return emittedText || prefix.trim() ? prefix : ""
      }
      // The next ACP chunk might complete a marker glued to a sentence.
      let keep = Math.min(misspelled.length - 1, pending.length)
      while (keep && !markers.some((token) => keep < token.length && pending.endsWith(token.slice(0, keep)))) keep--
      const end = pending.length - keep
      const text = pending.slice(0, end)
      if (!emittedText && !text.trim()) return ""
      emittedText = true
      pending = pending.slice(end)
      return text
    },
    finish(complete: boolean): { calls: ToolCall[]; text: string } {
      if (collecting === historyPrefix) {
        // Never execute a transcript imitation. Only request a correction for
        // a call-shaped suffix, not an ordinary explanation of the notation.
        if (complete && /^[\w-]+\]\s*[\w.-]+\(\s*\{/.test(pending) && pending.trimEnd().endsWith(")"))
          throw new ToolFormatError("Vibe ACP returned transcript notation instead of a current tool request")
        pending = historyPrefix + pending
        collecting = undefined
      }
      if (!complete || !collecting) {
        if (complete && required) throw new Error("Vibe ACP did not return the required tool call")
        return { calls: [], text: collecting ? "" : pending }
      }
      if (collecting === misspelled) throw new ToolFormatError("Vibe ACP misspelled the tool request marker")
      let items: unknown
      try {
        items = JSON.parse(pending.trim())
      } catch {
        throw new ToolFormatError("Vibe ACP returned invalid JSON in the tool request")
      }
      if (!Array.isArray(items) || !items.length)
        throw new ToolFormatError("Expected a nonempty JSON array of tool calls")
      const calls = items.map((item, index): ToolCall => {
        if (!names.has(item?.name))
          throw new ToolFormatError(`Tool call ${index + 1} has an unavailable name; use an exact listed function name`)
        if (!item.arguments || typeof item.arguments !== "object" || Array.isArray(item.arguments))
          throw new ToolFormatError(`Tool call ${index + 1} needs an arguments object, not an array or string`)
        return {
          type: "tool-call",
          toolCallId: randomUUID(),
          toolName: item.name,
          input: JSON.stringify(item.arguments),
        }
      })
      return { calls, text: "" }
    },
  }
}
