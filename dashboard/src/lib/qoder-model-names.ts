import { QODER_MODEL_DISPLAY_NAMES } from "./qoder-model-names.generated";

/**
 * Qoder files sessions under opaque server-side aliases (`smodel`, `gfmodel`,
 * `qmodel_38max`, …) that appear verbatim in bucket keys and transcripts. The
 * real display names live in the app's server-pushed UI texts and are mirrored
 * into the generated table by scripts/sync-qoder-model-names.cjs. Unknown
 * keys — new aliases not yet synced, and every non-Qoder model id — pass
 * through unchanged (returns null).
 */
export function qoderModelDisplayName(model: unknown): string | null {
  if (typeof model !== "string") return null;
  const trimmed = model.trim();
  if (!trimmed) return null;
  return QODER_MODEL_DISPLAY_NAMES[trimmed.toLowerCase()] || null;
}
