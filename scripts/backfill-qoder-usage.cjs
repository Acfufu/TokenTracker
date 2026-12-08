#!/usr/bin/env node
"use strict";

// Writes the ratio-reconstructed prompt tokens back into Qoder's raw session
// transcripts, so every reader of ~/.qoder (TokenTracker, magpie, anything
// else) sees recovered tokens without adapting — the parse-time estimate in
// src/lib/rollout.js only reaches TokenTracker's own ledger.
//
// What it does per zeroed pre-P0 row (all token fields 0, context_usage_ratio
// live, alias calibrated in QODER_RATIO_PROMPT_DENOMINATORS):
//   usage.input_tokens  = round(ratio × denominator)   (same formula, same
//                                                        rounding as the parser)
//   usage.usage_source  = "ratio-estimate"             (provenance + idempotence)
//   model_display       = "Sonus" | …                  (row-level, from the
//                                                        synced display-name table)
// Everything else on the row is left byte-identical; untouched lines are copied
// verbatim, and only rows we touch are re-stringified.
//
// Output/cache splits stay 0 — the ratio carries no such signal. Rows whose
// alias is not calibrated are skipped until the denominator table gains them,
// then the tool is re-run (markers make it idempotent).
//
// Safety: dry-run by default (--apply to write); per-file backup before the
// first write; atomic tmp+rename; files modified within --min-age-minutes
// (default 10) are skipped as possibly being appended live by Qoder — run
// again when Qoder is idle to catch them.
//
//   node scripts/backfill-qoder-usage.cjs            # dry run
//   node scripts/backfill-qoder-usage.cjs --apply [--qoder-dir ~/.qoder-cn]

const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  QODER_BACKFILL_USAGE_SOURCE,
  qoderRatioDenominator,
} = require("../src/lib/rollout");

const GENERATED_NAMES = path.join(
  __dirname,
  "..",
  "dashboard",
  "src",
  "lib",
  "qoder-model-names.generated.ts"
);

function parseArgs(argv) {
  const args = {
    apply: false,
    qoderDir: path.join(os.homedir(), ".qoder"),
    minAgeMinutes: 10,
    backupRoot: path.join(os.homedir(), ".tokentracker", "backups"),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") args.apply = true;
    else if (a === "--qoder-dir") args.qoderDir = path.resolve(argv[++i]);
    else if (a === "--min-age-minutes") args.minAgeMinutes = Number(argv[++i]);
    else if (a === "--backup-root") args.backupRoot = path.resolve(argv[++i]);
    else if (a === "--help" || a === "-h") {
      console.log(
        "usage: node scripts/backfill-qoder-usage.cjs [--apply] [--qoder-dir <dir>]\n" +
          "  [--min-age-minutes 10] [--backup-root <dir>]"
      );
      process.exit(0);
    } else {
      console.error("backfill-qoder-usage: unknown argument " + a);
      process.exit(1);
    }
  }
  if (!Number.isFinite(args.minAgeMinutes) || args.minAgeMinutes < 0) args.minAgeMinutes = 10;
  return args;
}

function readDisplayNames() {
  const names = {};
  if (!fs.existsSync(GENERATED_NAMES)) return names;
  const re = /^\s{2}"([^"]+)":\s"([^"]+)",?\s*$/gm;
  let m;
  while ((m = re.exec(fs.readFileSync(GENERATED_NAMES, "utf8")))) names[m[1]] = m[2];
  return names;
}

function listSessionFiles(dir) {
  const out = [];
  const projectsDir = path.join(dir, "projects");
  const walk = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch (_e) {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
    }
  };
  walk(projectsDir);
  return out.sort();
}

function backfillUsageInRow(record, displayNames) {
  if (!record || record.type !== "assistant") return null;
  const usage = record?.message?.usage;
  if (!usage || typeof usage !== "object") return null;
  if (usage.usage_source !== undefined) return null; // already backfilled (or Qoder ships its own marker)
  // Admission mirrors the parser exactly: the four token fields all zero (the
  // shape estimateQoderTokensFromRatio fires on), and the row really happened
  // (billable, or Qoder 0.4.x's billable=false-with-real-credits shape).
  if (
    (usage.input_tokens ?? 0) !== 0 ||
    (usage.output_tokens ?? 0) !== 0 ||
    (usage.cache_read_input_tokens ?? 0) !== 0 ||
    (usage.cache_creation_input_tokens ?? 0) !== 0
  ) {
    return null;
  }
  const credits = Number(usage.credits);
  const admitted = usage.billable !== false || (Number.isFinite(credits) && credits > 0);
  if (!admitted) return null;
  const ratio = usage.context_usage_ratio;
  if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio <= 0) return null;
  const model = typeof record.message.model === "string" ? record.message.model : "";
  // Segmented aliases (gfmodel's 200k→400k window) resolve per row timestamp;
  // rows without one are skipped — guessing an era would be exactly the guess
  // this tool refuses to make.
  const timestampMs = Date.parse(record.timestamp);
  if (!Number.isFinite(timestampMs)) return null;
  const denominator = qoderRatioDenominator(model, timestampMs);
  if (!denominator) return null; // alias not calibrated — honest zero, never guess
  const prompt = Math.round(ratio * denominator);
  if (prompt <= 0) return null;

  usage.input_tokens = prompt;
  usage.usage_source = QODER_BACKFILL_USAGE_SOURCE;
  if (displayNames[model]) record.model_display = displayNames[model];
  return prompt;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const displayNames = readDisplayNames();
  const files = listSessionFiles(args.qoderDir);
  const minAgeMs = args.minAgeMinutes * 60_000;
  const now = Date.now();

  const stats = {
    files: files.length,
    filesWritten: 0,
    rowsBackfilled: 0,
    tokensBackfilled: 0,
    perAlias: {},
    filesSkippedActive: 0,
    filesBackedUp: 0,
  };
  const backupRoot = path.join(
    args.backupRoot,
    "qoder-usage-backfill-" + new Date().toISOString().replace(/[:.]/g, "-")
  );

  for (const filePath of files) {
    let raw;
    try {
      raw = fs.readFileSync(filePath, "utf8");
    } catch (_e) {
      continue;
    }
    const st = fs.statSync(filePath);
    const active = now - st.mtimeMs < minAgeMs;

    const lines = raw.split("\n");
    let changed = 0;
    let fileTokens = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.includes('"usage"')) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch (_e) {
        continue;
      }
      const prompt = backfillUsageInRow(record, displayNames);
      if (prompt === null) continue;
      lines[i] = JSON.stringify(record);
      changed++;
      fileTokens += prompt;
      const alias = record.message.model;
      stats.perAlias[alias] = (stats.perAlias[alias] || 0) + prompt;
    }
    if (!changed) continue;
    stats.rowsBackfilled += changed;
    stats.tokensBackfilled += fileTokens;
    if (active) {
      stats.filesSkippedActive++;
      continue;
    }
    if (!args.apply) continue;

    const rel = path.relative(args.qoderDir, filePath);
    const backupPath = path.join(backupRoot, rel);
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    if (!fs.existsSync(backupPath)) {
      fs.copyFileSync(filePath, backupPath);
      stats.filesBackedUp++;
    }
    const tmpPath = filePath + ".backfill-tmp";
    fs.writeFileSync(tmpPath, lines.join("\n"), "utf8");
    fs.renameSync(tmpPath, filePath);
    stats.filesWritten++;
  }

  console.log(
    (args.apply ? "Backfill applied" : "Dry run (pass --apply to write)") + " — " + args.qoderDir
  );
  console.log(
    "files: " +
      stats.files +
      " scanned, " +
      stats.rowsBackfilled +
      " rows matched (" +
      stats.tokensBackfilled +
      " input tokens), " +
      stats.filesWritten +
      " written, " +
      stats.filesSkippedActive +
      " skipped as active" +
      (stats.filesBackedUp ? ", " + stats.filesBackedUp + " backed up to " + backupRoot : "")
  );
  for (const [alias, tokens] of Object.entries(stats.perAlias).sort()) {
    console.log("  " + alias + ": " + tokens.toLocaleString() + " tokens");
  }
  if (stats.filesSkippedActive) {
    console.log(
      stats.filesSkippedActive +
        " file(s) were modified within the last " +
        args.minAgeMinutes +
        " min and were left alone — run again when Qoder is idle."
    );
  }
}

try {
  main();
} catch (err) {
  console.error("backfill-qoder-usage: " + (err && err.stack || err.message));
  process.exit(1);
}
