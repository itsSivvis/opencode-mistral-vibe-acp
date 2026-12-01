import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import type { Catalog } from "./catalog.js"

const entry = z.object({
  id: z.string(),
  aliases: z.array(z.string()).optional(),
  max_context_length: z.number().int().positive(),
})
type Entry = z.infer<typeof entry>

function contextFor(id: string, entries: Entry[]) {
  // Vibe can list a paid model's canonical ID as an alias of its free variant.
  const exact = entries.filter((e) => e.id === id)
  const matches = exact.length ? exact : entries.filter((e) => e.aliases?.includes(id))
  const sizes = new Set(matches.map((e) => e.max_context_length))
  if (sizes.size === 1) return matches[0]!.max_context_length
}

function formatContext(tokens: number) {
  if (tokens % 1048576 === 0) return `${tokens / 1048576}M`
  if (tokens % 1024 === 0) return `${tokens / 1024}K`
  return String(tokens)
}

/** ACP exposes names and IDs, but not context limits in its model options. */
export async function pickerModels(
  models: Catalog["models"],
  vibeHome = process.env.VIBE_HOME ?? join(homedir(), ".vibe"),
) {
  const counts = new Map<string, number>()
  // The local preset uses “GLM-5.3” while the online catalog uses “GLM 5.3”.
  const keys = models.map(({ name }) =>
    name
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, " "),
  )
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
  const entries: Entry[] = []
  try {
    const accounts = JSON.parse(await readFile(join(vibeHome, "model_catalog_cache.json"), "utf8"))
    for (const account of Object.values(accounts)) {
      const parsed = z.object({ payload: z.object({ models: z.array(z.unknown()) }) }).safeParse(account)
      if (!parsed.success) continue
      for (const item of parsed.data.payload.models) {
        const model = entry.safeParse(item)
        if (model.success) entries.push(model.data)
      }
    }
  } catch {
    // Missing or unreadable cache: use the ACP aliases to distinguish entries.
  }
  const sizes = models.map((m) => contextFor(m.id, entries))
  return models.map((model, i) => {
    const size = sizes[i]
    const enriched = size === undefined ? model : { ...model, context: size }
    if (counts.get(keys[i]!) === 1) return enriched
    const ambiguous = keys.some((key, j) => j !== i && key === keys[i] && sizes[j] === size)
    const label = size ? `${formatContext(size)} ctx${ambiguous ? `, ${model.id}` : ""}` : model.id
    return { ...enriched, name: `${model.name} (${label})` }
  })
}
