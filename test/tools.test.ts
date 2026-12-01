import { expect, test } from "bun:test"
import { toolTurn } from "../src/tools.js"

const options = {
  prompt: [],
  tools: [{ type: "function" as const, name: "lookup", inputSchema: { type: "object" as const } }],
}

test("calls in one reply receive distinct IDs; the marker only works for its own turn", () => {
  const first = toolTurn(options)!
  const second = toolTurn(options)!
  const marker = first.instructions.match(/^OPENCODE_CALLS_.+$/m)![0]
  const reply = `${marker}\n${JSON.stringify([1, 2].map((n) => ({ name: "lookup", arguments: { n } })))}`
  expect(first.text(reply)).toBe("")
  const calls = first.finish(true).calls
  expect(calls.map((c) => JSON.parse(c.input))).toEqual([{ n: 1 }, { n: 2 }])
  expect(new Set(calls.map((c) => c.toolCallId)).size).toBe(2)
  expect(second.text(reply)).toBe(reply)
  expect(second.finish(true).calls).toEqual([])
})

test("streams ordinary text and preserves an unfinished marker prefix at end of turn", () => {
  const turn = toolTurn(options)!
  expect(turn.text("before OPEN")).toBe("before ")
  expect(turn.text(" source OPENCODE_")).toBe("OPEN source ")
  expect(turn.finish(true)).toEqual({ text: "OPENCODE_", calls: [] })
})

test("a forced choice cannot silently end with a plain answer", () => {
  const turn = toolTurn({ ...options, toolChoice: { type: "required" } })!
  turn.text("No call")
  expect(() => turn.finish(true)).toThrow("required tool call")
  expect(() => toolTurn({ ...options, toolChoice: { type: "tool", toolName: "missing" } })).toThrow(
    "available function",
  )
})

test("discussing transcript notation stays text", () => {
  const turn = toolTurn(options)!
  const example = 'Das alte Format war `[Assistant tool call old-id] lookup({"n":1})`.'
  const prefix = turn.text(example)
  expect(turn.finish(true)).toEqual({ text: example.slice(prefix.length), calls: [] })
})
