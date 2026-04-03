import {
  normalizeMemoryHierarchyConfig,
  type MemoryHierarchyConfig,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import {
  DEFAULT_PI_COMPACTION_RESERVE_TOKENS_FLOOR,
  parseNonNegativeByteSize,
  resolveCronStyleNow,
  SILENT_REPLY_TOKEN,
  type MemoryFlushPlan,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/memory-core-host-runtime-core";

export const DEFAULT_MEMORY_FLUSH_SOFT_TOKENS = 4000;
export const DEFAULT_MEMORY_FLUSH_FORCE_TRANSCRIPT_BYTES = 2 * 1024 * 1024;

function createMemoryFlushTargetHint(relativePath: string): string {
  const parentDir = relativePath.includes("/")
    ? relativePath.slice(0, relativePath.lastIndexOf("/"))
    : ".";
  return `Store durable memories only in ${relativePath} (create ${parentDir}/ if needed).`;
}

function createMemoryFlushPromotionHint(params: {
  relativePath: string;
  layer1Path: string;
}): string {
  return `Only append to ${params.layer1Path} when promoting an evergreen routing summary; otherwise keep detailed facts in ${params.relativePath}.`;
}

function createMemoryFlushAppendOnlyHint(relativePath: string): string {
  return `If ${relativePath} already exists, APPEND new content only and do not overwrite existing entries.`;
}

function createMemoryFlushReadOnlyHint(layer1Path: string): string {
  return `Treat workspace bootstrap/reference files such as ${layer1Path}, SOUL.md, TOOLS.md, and AGENTS.md as read-only during this flush; never overwrite, replace, or edit them.`;
}

function buildMemoryFlushSafetyHints(params: {
  relativePath: string;
  layer1Path: string;
  includePromotionHint: boolean;
}): string[] {
  const hints = [
    createMemoryFlushTargetHint(params.relativePath),
    createMemoryFlushAppendOnlyHint(params.relativePath),
    createMemoryFlushReadOnlyHint(params.layer1Path),
  ];
  if (params.includePromotionHint) {
    hints.splice(1, 0, createMemoryFlushPromotionHint(params));
  }
  return hints;
}

function createDefaultMemoryFlushPrompt(params: {
  relativePath: string;
  layer1Path: string;
  includePromotionHint: boolean;
}): string {
  const hints = buildMemoryFlushSafetyHints(params);
  return [
    "Pre-compaction memory flush.",
    ...hints,
    "Do NOT create timestamped variant files (e.g., YYYY-MM-DD-HHMM.md); always use the canonical YYYY-MM-DD.md filename.",
    `If nothing to store, reply with ${SILENT_REPLY_TOKEN}.`,
  ].join(" ");
}

function createDefaultMemoryFlushSystemPrompt(params: {
  relativePath: string;
  layer1Path: string;
  includePromotionHint: boolean;
}): string {
  return [
    "Pre-compaction memory flush turn.",
    "The session is near auto-compaction; capture durable memories to disk.",
    ...buildMemoryFlushSafetyHints(params),
    `You may reply, but usually ${SILENT_REPLY_TOKEN} is correct.`,
  ].join(" ");
}

const DEFAULT_HIERARCHY = normalizeMemoryHierarchyConfig();
const DEFAULT_DAILY_RELATIVE_PATH = `${DEFAULT_HIERARCHY.legacyDailyDir}/YYYY-MM-DD.md`;

export const DEFAULT_MEMORY_FLUSH_PROMPT = createDefaultMemoryFlushPrompt({
  relativePath: DEFAULT_DAILY_RELATIVE_PATH,
  layer1Path: DEFAULT_HIERARCHY.layer1Path,
  includePromotionHint: DEFAULT_HIERARCHY.consolidationEnabled,
});

export const DEFAULT_MEMORY_FLUSH_SYSTEM_PROMPT = createDefaultMemoryFlushSystemPrompt({
  relativePath: DEFAULT_DAILY_RELATIVE_PATH,
  layer1Path: DEFAULT_HIERARCHY.layer1Path,
  includePromotionHint: DEFAULT_HIERARCHY.consolidationEnabled,
});

function formatDateStampInTimezone(nowMs: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(nowMs));
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;
  if (year && month && day) {
    return `${year}-${month}-${day}`;
  }
  return new Date(nowMs).toISOString().slice(0, 10);
}

function normalizeNonNegativeInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  const int = Math.floor(value);
  return int >= 0 ? int : null;
}

function ensureNoReplyHint(text: string): string {
  if (text.includes(SILENT_REPLY_TOKEN)) {
    return text;
  }
  return `${text}\n\nIf no user-visible reply is needed, start with ${SILENT_REPLY_TOKEN}.`;
}

function ensureMemoryFlushSafetyHints(text: string, requiredHints: string[]): string {
  let next = text.trim();
  for (const hint of requiredHints) {
    if (!next.includes(hint)) {
      next = next ? `${next}\n\n${hint}` : hint;
    }
  }
  return next;
}

function dedupeWriteTargets(
  targets: Array<{ layer: "layer1" | "layer2"; relativePath: string }>,
): Array<{ layer: "layer1" | "layer2"; relativePath: string }> {
  const seen = new Set<string>();
  const deduped: Array<{ layer: "layer1" | "layer2"; relativePath: string }> = [];
  for (const target of targets) {
    const key = `${target.layer}:${target.relativePath}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(target);
  }
  return deduped;
}

function resolveFlushHierarchy(cfg?: OpenClawConfig): MemoryHierarchyConfig {
  const defaults = cfg?.agents?.defaults?.memorySearch;
  return normalizeMemoryHierarchyConfig(defaults?.hierarchy);
}

function appendCurrentTimeLine(text: string, timeLine: string): string {
  const trimmed = text.trimEnd();
  if (!trimmed) {
    return timeLine;
  }
  if (trimmed.includes("Current time:")) {
    return trimmed;
  }
  return `${trimmed}\n${timeLine}`;
}

export function buildMemoryFlushPlan(
  params: {
    cfg?: OpenClawConfig;
    nowMs?: number;
  } = {},
): MemoryFlushPlan | null {
  const resolved = params;
  const nowMs = Number.isFinite(resolved.nowMs) ? (resolved.nowMs as number) : Date.now();
  const cfg = resolved.cfg;
  const defaults = cfg?.agents?.defaults?.compaction?.memoryFlush;
  if (defaults?.enabled === false) {
    return null;
  }

  const softThresholdTokens =
    normalizeNonNegativeInt(defaults?.softThresholdTokens) ?? DEFAULT_MEMORY_FLUSH_SOFT_TOKENS;
  const forceFlushTranscriptBytes =
    parseNonNegativeByteSize(defaults?.forceFlushTranscriptBytes) ??
    DEFAULT_MEMORY_FLUSH_FORCE_TRANSCRIPT_BYTES;
  const reserveTokensFloor =
    normalizeNonNegativeInt(cfg?.agents?.defaults?.compaction?.reserveTokensFloor) ??
    DEFAULT_PI_COMPACTION_RESERVE_TOKENS_FLOOR;
  const hierarchy = resolveFlushHierarchy(cfg);

  const { timeLine, userTimezone } = resolveCronStyleNow(cfg ?? {}, nowMs);
  const dateStamp = formatDateStampInTimezone(nowMs, userTimezone);
  const relativePath = `${hierarchy.legacyDailyDir}/${dateStamp}.md`;
  const writeTargets = dedupeWriteTargets([
    { layer: "layer2" as const, relativePath },
    ...(hierarchy.consolidationEnabled
      ? [{ layer: "layer1" as const, relativePath: hierarchy.layer1Path }]
      : []),
  ]);
  const requiredHints = buildMemoryFlushSafetyHints({
    relativePath: `${hierarchy.legacyDailyDir}/YYYY-MM-DD.md`,
    layer1Path: hierarchy.layer1Path,
    includePromotionHint: hierarchy.consolidationEnabled,
  });

  const promptBase = ensureNoReplyHint(
    ensureMemoryFlushSafetyHints(
      defaults?.prompt?.trim() ||
        createDefaultMemoryFlushPrompt({
          relativePath: `${hierarchy.legacyDailyDir}/YYYY-MM-DD.md`,
          layer1Path: hierarchy.layer1Path,
          includePromotionHint: hierarchy.consolidationEnabled,
        }),
      requiredHints,
    ),
  );
  const systemPrompt = ensureNoReplyHint(
    ensureMemoryFlushSafetyHints(
      defaults?.systemPrompt?.trim() ||
        createDefaultMemoryFlushSystemPrompt({
          relativePath: `${hierarchy.legacyDailyDir}/YYYY-MM-DD.md`,
          layer1Path: hierarchy.layer1Path,
          includePromotionHint: hierarchy.consolidationEnabled,
        }),
      requiredHints,
    ),
  );

  return {
    softThresholdTokens,
    forceFlushTranscriptBytes,
    reserveTokensFloor,
    prompt: appendCurrentTimeLine(promptBase.replaceAll("YYYY-MM-DD", dateStamp), timeLine),
    systemPrompt: systemPrompt.replaceAll("YYYY-MM-DD", dateStamp),
    relativePath,
    writeTargets,
  };
}
