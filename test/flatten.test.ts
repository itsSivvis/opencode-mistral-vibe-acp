import { expect, test } from "bun:test"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { flatten } from "../src/flatten.js"

test("renders system instructions, transcript, tool calls, results and images", () => {
  const blocks = flatten([
    { role: "system", content: "Instructions" },
    { role: "user", content: [{ type: "text", text: "Read the file" }] },
    {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "call12345", toolName: "read", input: { path: "test" } }],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call12345",
          toolName: "read",
          output: { type: "error-text", value: "Denied" },
        },
      ],
    },
    { role: "user", content: [{ type: "file", mediaType: "image/png", data: new Uint8Array([1, 2, 3]) }] },
  ] as LanguageModelV3Prompt)
  const text = blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")
  expect(text).toContain("[System instructions]\nInstructions")
  expect(text).toContain("[user]\nRead the file")
  expect(text).toContain(
    '[Past OpenCode action; historical record only]\n{"id":"call12345","name":"read","input":{"path":"test"}}',
  )
  expect(text).toContain("[Tool result for read (call call12345)]\nDenied")
  expect(text).toContain("[End of transcript]\nWrite the assistant's next reply now.")
  expect(blocks).toContainEqual({ type: "image", data: "AQID", mimeType: "image/png" })
})

test("keeps image outputs of tool results as native blocks", () => {
  const blocks = flatten([
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call12345",
          toolName: "screenshot",
          output: { type: "content", value: [{ type: "image-data", data: "AQID", mediaType: "image/png" }] },
        },
      ],
    },
  ] as LanguageModelV3Prompt)
  expect(blocks).toContainEqual({ type: "image", data: "AQID", mimeType: "image/png" })
})

test("rejects non-image attachments", () => {
  expect(() =>
    flatten([
      { role: "user", content: [{ type: "file", mediaType: "application/pdf", data: new Uint8Array([1]) }] },
    ] as LanguageModelV3Prompt),
  ).toThrow("image attachments")
})
