import { z } from "zod"

/**
 * The ACP fallback catalog: what `vibe-acp` advertised at probe time.
 *
 * Unlike the curated model catalog of the direct Vibe bridge, the ACP agent
 * only exposes the models configured in Vibe's user model configuration, and
 * the thinking levels it accepts. IDs are Vibe's model aliases.
 */
export const Catalog = z.object({
  type: z.literal("catalog"),
  agent: z.object({ name: z.string(), title: z.string(), version: z.string() }),
  images: z.boolean(),
  models: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      context: z.number().int().positive().optional(),
      description: z.string().optional(),
      // Thinking levels as the agent reports them for this model; models may
      // differ (e.g. DeepSeek offers none/low/high/xhigh/max, Mistral off/high).
      thinking: z.array(z.object({ id: z.string(), name: z.string() })),
    }),
  ),
})
export type Catalog = z.infer<typeof Catalog>

export const EMPTY: Catalog = {
  type: "catalog",
  agent: { name: "mistral-vibe", title: "Mistral Vibe", version: "" },
  images: false,
  models: [],
}

export const select = (options: unknown, id: string) => {
  const found = (
    options as { id?: string; options?: { value: string; name: string; description?: string }[] }[] | undefined
  )?.find((option) => option?.id === id)
  return found?.options ?? []
}
