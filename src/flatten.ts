import type { LanguageModelV3Prompt, LanguageModelV3ToolResultOutput } from "@ai-sdk/provider"
import type { ContentBlock } from "./acp.js"

/**
 * Flatten one OpenCode model request into a single ACP prompt.
 *
 * The ACP agent has its own harness, so the whole conversation travels as one
 * textual transcript: one user turn in, one assistant reply out. Tool calls and
 * results from OpenCode's harness are rendered as transcript sections; images
 * stay native ACP image blocks.
 */

const PREAMBLE = `This message transports a conversation transcript from another agent
harness (OpenCode). You provide the model responses for that harness. Continue
the conversation by writing the assistant's next reply as plain text, and
nothing else. All tool calls were already executed by the other harness and
their results are part of the transcript; do not run tools, do not modify
files. Reply in the conversation's language.`

export function flatten(prompt: LanguageModelV3Prompt, toolInstructions?: string): ContentBlock[] {
  const blocks: ContentBlock[] = [
    {
      type: "text",
      text: toolInstructions
        ? "Continue the OpenCode transcript below. Follow the tool-request format after the transcript. Do not execute tools yourself."
        : PREAMBLE,
    },
  ]
  const system = prompt
    .flatMap((message) => (message.role === "system" && message.content ? [message.content] : []))
    .join("\n\n")
  if (system) blocks.push({ type: "text", text: `[System instructions]\n${system}` })
  if (prompt.some((message) => message.role !== "system"))
    blocks.push({ type: "text", text: "[Conversation transcript]" })
  for (const message of prompt) {
    if (message.role === "system") continue
    if (message.role === "tool") {
      for (const part of message.content) {
        if (part.type !== "tool-result") throw new Error("Vibe ACP does not support provider tool approvals")
        blocks.push({
          type: "text",
          text: `[Tool result for ${part.toolName} (call ${part.toolCallId})]\n${render(part.output)}`,
        })
        for (const image of images(part.output)) blocks.push(image)
      }
      continue
    }
    const text: string[] = []
    const imagesOfTurn: ContentBlock[] = []
    for (const part of message.content) {
      if (part.type === "text" && part.text) text.push(`[${message.role}]\n${part.text}`)
      if (part.type === "file") {
        if (part.data instanceof URL) throw new Error("Vibe ACP requires downloaded image attachments")
        imagesOfTurn.push(
          image(typeof part.data === "string" ? part.data : Buffer.from(part.data).toString("base64"), part.mediaType),
        )
      }
      if (part.type === "tool-call")
        text.push(
          `[Past OpenCode action; historical record only]\n${JSON.stringify({ id: part.toolCallId, name: part.toolName, input: part.input })}`,
        )
      // Reasoning parts are the model's internal scratchpad, not conversation.
    }
    for (const block of text) blocks.push({ type: "text", text: block })
    blocks.push(...imagesOfTurn)
  }
  blocks.push({
    type: "text",
    text: `[End of transcript]\n${toolInstructions ?? "Write the assistant's next reply now."}`,
  })
  return blocks
}

function image(data: string, media: string): ContentBlock {
  if (!media.startsWith("image/")) throw new Error("Mistral Vibe supports image attachments, not this file type")
  return { type: "image", data, mimeType: media }
}

function images(output: LanguageModelV3ToolResultOutput): ContentBlock[] {
  if (output.type !== "content") return []
  return output.value.flatMap((part): ContentBlock[] => {
    if (part.type === "image-data" || part.type === "file-data") return [image(part.data, part.mediaType)]
    return []
  })
}

function render(value: LanguageModelV3ToolResultOutput): string {
  if (value.type === "execution-denied") return value.reason ?? "Tool execution denied"
  if (value.type === "text" || value.type === "error-text") return value.value
  if (value.type === "json" || value.type === "error-json") return JSON.stringify(value.value)
  return value.value
    .flatMap((part): string[] => {
      if (part.type === "text") return [part.text]
      if (part.type === "image-data" || part.type === "file-data") return ["[image attachment]"]
      return []
    })
    .join("\n")
}
