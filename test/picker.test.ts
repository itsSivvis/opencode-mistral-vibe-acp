import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pickerModels } from "../src/picker.js"
import { Catalog, EMPTY } from "../src/catalog.js"

test("distinguishes local and catalog spellings using canonical context sizes before aliases", async () => {
  const home = await mkdtemp(join(tmpdir(), "vibe-picker-"))
  const models = [
    { id: "paid", name: "GLM-5.3 Flash", thinking: [] },
    { id: "free", name: "GLM 5.3 Flash", thinking: [] },
    { id: "solo", name: "Unique", thinking: [] },
  ]
  try {
    expect((await pickerModels(models, home)).map((m) => m.name)).toEqual([
      "GLM-5.3 Flash (paid)",
      "GLM 5.3 Flash (free)",
      "Unique",
    ])
    await writeFile(
      join(home, "model_catalog_cache.json"),
      JSON.stringify({
        account: {
          payload: {
            models: [
              { id: "free", aliases: ["paid"], max_context_length: 262144 },
              { id: "paid", max_context_length: 1048576 },
            ],
          },
        },
      }),
    )
    expect((await pickerModels(models, home)).map((m) => m.name)).toEqual([
      "GLM-5.3 Flash (1M ctx)",
      "GLM 5.3 Flash (256K ctx)",
      "Unique",
    ])
    // The limit must survive storage/schema validation even with no picker duplicates.
    const single = [{ ...models[0]!, id: "paid" }]
    const saved = Catalog.parse({ ...EMPTY, models: await pickerModels(single, home) })
    expect(saved.models[0]).toEqual({ ...single[0]!, context: 1048576 })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
