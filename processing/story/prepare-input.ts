import { readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { StoryBriefing, StoryInput } from "./contract.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const isMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isId = (value: unknown): value is number => isMs(value) && value > 0;

function readArtifact(value: unknown, label: string) {
  if (!isRecord(value) || value.timeUnit !== "ms" ||
    value.timeOrigin !== "recording" || !isMs(value.durationMs) || value.durationMs === 0 ||
    !isText(value.model) || !Array.isArray(value.segments) || !value.segments.length) {
    throw new Error(`Expected ${label}: recording-relative ms, positive duration, model and nonempty segments`);
  }
  const durationMs = value.durationMs;
  const ids = new Set<number>();
  let previousEnd = 0;
  const segments = (value.segments as unknown[]).map((segment, index) => {
    if (!isRecord(segment) || !isId(segment.id) || ids.has(segment.id) ||
      !isMs(segment.startMs) || !isMs(segment.endMs) || segment.endMs <= segment.startMs ||
      segment.startMs < previousEnd || segment.endMs > durationMs ||
      !isText(segment.text)) {
      throw new Error(`Invalid ${label} segment at index ${index}: check IDs, text, ordered non-overlapping timing and duration bounds`);
    }
    ids.add(segment.id);
    previousEnd = segment.endMs;
    return {
      id: segment.id, startMs: segment.startMs, endMs: segment.endMs, text: segment.text,
      raw: segment,
    };
  });
  return {
    timeUnit: "ms" as const, timeOrigin: "recording" as const,
    durationMs, model: value.model, segments,
  };
}

function readBriefing(value: unknown): StoryBriefing {
  if (!isRecord(value)) throw new Error("Expected an optional story briefing object");
  const briefing: StoryBriefing = {};
  for (const [field, text] of Object.entries(value)) {
    if (field !== "product" && field !== "audience" && field !== "userGoal" &&
      field !== "problem" && field !== "character") {
      throw new Error(`Unknown story briefing field: ${field}`);
    }
    if (!isText(text)) throw new Error(`Story briefing ${field} must be nonempty text; omit unknown details`);
    briefing[field] = text;
  }
  return briefing;
}

// Validate unknown data and copy only contract fields, without rewriting source text or timing.
export function prepareStoryInput(
  recordingId: string,
  transcriptValue: unknown,
  scriptValue: unknown,
  briefingValue?: unknown,
) {
  if (!isText(recordingId)) throw new Error("Expected a nonempty recording ID");
  const transcript = readArtifact(transcriptValue, "Step 1 transcript");
  const script = readArtifact(scriptValue, "Step 3 script");
  if (transcript.durationMs !== script.durationMs || transcript.segments.length !== script.segments.length) {
    throw new Error("Step 1 transcript and Step 3 script durations/segment counts differ; use artifacts from the same run");
  }
  const transcriptSegments = transcript.segments.map(({ raw, ...segment }) => {
    if (!Array.isArray(raw.words)) throw new Error(`Step 1 segment ${segment.id} must include a words array`);
    let previousEnd = segment.startMs;
    const words = (raw.words as unknown[]).map((word, index) => {
      if (!isRecord(word) || !isText(word.text) || !isMs(word.startMs) || !isMs(word.endMs) ||
        word.endMs < word.startMs || word.startMs < previousEnd || word.endMs > segment.endMs) {
        throw new Error(`Invalid Step 1 word ${index} in segment ${segment.id}: check text and recording-relative timing`);
      }
      previousEnd = word.endMs;
      return { text: word.text, startMs: word.startMs, endMs: word.endMs };
    });
    return { ...segment, words };
  });
  const scriptSegments = script.segments.map(({ raw, ...segment }, index) => {
    const original = transcriptSegments[index];
    if (segment.id !== original.id || segment.startMs !== original.startMs ||
      segment.endMs !== original.endMs || raw.originalText !== original.text) {
      throw new Error(`Step 3 segment ${segment.id} does not match Step 1 IDs, slots or originalText; use artifacts from the same run`);
    }
    if (!Array.isArray(raw.zoomIds) || !raw.zoomIds.every(isId) ||
      new Set(raw.zoomIds).size !== raw.zoomIds.length) {
      throw new Error(`Step 3 segment ${segment.id} must include unique positive integer zoomIds`);
    }
    return { ...segment, originalText: original.text, zoomIds: [...raw.zoomIds] };
  });
  const input: StoryInput = {
    recordingId,
    transcript: { ...transcript, segments: transcriptSegments },
    script: { ...script, segments: scriptSegments },
    ...(briefingValue === undefined ? {} : { briefing: readBriefing(briefingValue) }),
  };
  return {
    input,
    warnings: [
      "Recording identity is unverified: Step 1 and Step 3 contain no shared recording ID or source hash. Matching text, IDs and timing cannot prove origin; confirm both artifacts belong to this recording.",
    ],
  };
}

export async function readJson(path: string, label: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error(`Missing ${label}: ${path}`, { cause: error });
    }
    throw new Error(`Cannot read ${label}: ${path}`, { cause: error });
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error(`Invalid JSON in ${label}: ${path}`, { cause: error });
  }
}

// Read the fixed Step 1/3 paths in one folder; a briefing is read only when explicitly supplied.
export async function loadStoryInput(recording: string, options: { briefingPath?: string } = {}) {
  if (!isText(recording)) throw new Error("Expected a recording folder path");
  if (options.briefingPath !== undefined && !isText(options.briefingPath)) {
    throw new Error("Expected a nonempty story briefing path");
  }
  const folder = resolve(recording);
  const [transcript, script, briefing] = await Promise.all([
    readJson(join(folder, "step-1-transcribe", "transcript.json"), "Step 1 transcript"),
    readJson(join(folder, "step-3-rewrite-script", "script.json"), "Step 3 script"),
    options.briefingPath === undefined
      ? undefined
      : readJson(resolve(options.briefingPath), "story briefing"),
  ]);
  return prepareStoryInput(basename(folder), transcript, script, briefing);
}
