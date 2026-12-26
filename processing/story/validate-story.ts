import type {
  Story, StoryCharacter, StoryContext, StoryInput, StoryScene, StorySource, StoryText, SuppliedStoryText,
} from "./contract.ts";

export const CONTEXT_FIELDS = [
  "product", "audience", "userGoal", "problem", "demonstratedSolution", "supportedOutcome",
] as const;
export const BRIEFING_FIELDS = ["product", "audience", "userGoal", "problem", "character"] as const;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function readObject(value: unknown, fields: readonly string[], label: string) {
  if (!isRecord(value) || Object.keys(value).length !== fields.length ||
    !fields.every((field) => Object.hasOwn(value, field))) {
    throw new Error(`Invalid story ${label}: expected exactly ${fields.join(", ")}`);
  }
  return value;
}

export function readText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Invalid story ${label}: expected nonempty text`);
  return value;
}

const isMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function readSource(value: unknown): StorySource {
  if (!isRecord(value)) throw new Error("Invalid story source reference");
  if (value.kind === "briefing") {
    const { field } = readObject(value, ["kind", "field"], "briefing reference");
    if (field !== "product" && field !== "audience" && field !== "userGoal" &&
      field !== "problem" && field !== "character") {
      throw new Error("Invalid story briefing reference field");
    }
    return { kind: "briefing", field };
  }
  const source = readObject(value, [
    "kind", "artifact", "segmentId", "timeUnit", "timeOrigin", "startMs", "endMs",
  ], "segment reference");
  const { artifact, segmentId, startMs, endMs } = source;
  if (source.kind !== "segment" || (artifact !== "transcript" && artifact !== "script") ||
    source.timeUnit !== "ms" || source.timeOrigin !== "recording") {
    throw new Error("Invalid story segment reference artifact or recording-relative units/origin");
  }
  if (!isMs(segmentId) || segmentId === 0 || !isMs(startMs) || !isMs(endMs) || endMs <= startMs) {
    throw new Error("Invalid story segment reference ID or recording slot");
  }
  return { kind: "segment", artifact, segmentId, timeUnit: "ms", timeOrigin: "recording", startMs, endMs };
}

function checkSource(source: StorySource, input: StoryInput) {
  if (source.kind === "briefing") {
    if (!input.briefing?.[source.field]) throw new Error("Story reference points to an absent briefing field");
    return;
  }
  const segment = input[source.artifact].segments.find(({ id }) => id === source.segmentId);
  if (!segment || source.startMs !== segment.startMs || source.endMs !== segment.endMs) {
    throw new Error("Story segment reference must match an existing segment ID and exact source slot");
  }
}

type SourceReader = (value: unknown) => StorySource;

function readSupplied(value: unknown, sourceReader: SourceReader): SuppliedStoryText {
  const supplied = readObject(value, ["kind", "text", "sources"], "supplied text");
  if (supplied.kind !== "supplied" || !Array.isArray(supplied.sources) || !supplied.sources.length) {
    throw new Error("Invalid story supplied text: expected nonempty source references");
  }
  const [first, ...rest] = supplied.sources as unknown[];
  return {
    kind: "supplied", text: readText(supplied.text, "supplied text"),
    sources: [sourceReader(first), ...rest.map(sourceReader)],
  };
}

function readStoryText(value: unknown, sourceReader: SourceReader): StoryText {
  if (isRecord(value) && value.kind === "fictional") {
    const fictional = readObject(value, ["kind", "text"], "fictional text");
    return { kind: "fictional", text: readText(fictional.text, "fictional text") };
  }
  return readSupplied(value, sourceReader);
}

function readScenes(value: unknown, sourceReader: SourceReader, ids: Set<string>): [StoryScene, ...StoryScene[]] {
  if (!Array.isArray(value) || !value.length) throw new Error("Invalid story scenes: expected a nonempty list");
  const scenes = (value as unknown[]).map((value): StoryScene => {
    const scene = readObject(value, ["id", "narration", "overlayText", "visualDescription"], "scene");
    const id = readText(scene.id, "scene ID");
    if (id !== id.trim() || ids.has(id)) throw new Error("Invalid story scene ID: duplicate or surrounding whitespace");
    ids.add(id);
    if (!Array.isArray(scene.narration) || !scene.narration.length || !Array.isArray(scene.overlayText)) {
      throw new Error("Invalid story scene: expected nonempty narration and an overlayText array");
    }
    const [first, ...rest] = scene.narration as unknown[];
    return {
      id,
      narration: [readStoryText(first, sourceReader), ...rest.map((text) => readStoryText(text, sourceReader))],
      overlayText: (scene.overlayText as unknown[]).map((text) => readStoryText(text, sourceReader)),
      visualDescription: readText(scene.visualDescription, "visual description"),
    };
  });
  return [scenes[0], ...scenes.slice(1)];
}

function readStory(
  value: unknown,
  recordingId: string,
  sourceReader: SourceReader,
  allowLocalReference: boolean,
): Story {
  const story = readObject(value, [
    "version", "recordingId", "context", "unresolvedContext", "character", "scenes",
  ], "root");
  if (story.version !== 1 || !recordingId.trim() || story.recordingId !== recordingId) {
    throw new Error("Invalid story version or recordingId");
  }
  const rawContext = readObject(story.context, CONTEXT_FIELDS, "context");
  const context: StoryContext = {
    product: null, audience: null, userGoal: null, problem: null,
    demonstratedSolution: null, supportedOutcome: null,
  };
  for (const field of CONTEXT_FIELDS) {
    context[field] = rawContext[field] === null ? null : readSupplied(rawContext[field], sourceReader);
  }
  const hasLocalReference = allowLocalReference && isRecord(story.character) &&
    Object.hasOwn(story.character, "referenceImage");
  const characterFields = ["name", "role", "appearance", "situation"] as const;
  const rawCharacter = readObject(
    story.character, hasLocalReference ? [...characterFields, "referenceImage"] : characterFields, "character",
  );
  const character: StoryCharacter = {
    name: readStoryText(rawCharacter.name, sourceReader), role: readStoryText(rawCharacter.role, sourceReader),
    appearance: readStoryText(rawCharacter.appearance, sourceReader),
    situation: readStoryText(rawCharacter.situation, sourceReader),
  };
  if (!Array.isArray(story.unresolvedContext)) throw new Error("Invalid story unresolvedContext list");
  const unresolvedFields = new Set<string>();
  const unresolvedContext = (story.unresolvedContext as unknown[]).map((value): Story["unresolvedContext"][number] => {
    const question = readObject(value, ["field", "question"], "unresolved context");
    const field = question.field;
    if (field !== "character" && field !== "product" && field !== "audience" && field !== "userGoal" &&
      field !== "problem" && field !== "demonstratedSolution" && field !== "supportedOutcome") {
      throw new Error("Invalid story unresolved context field");
    }
    if (unresolvedFields.has(field) || (field !== "character" && context[field] !== null)) {
      throw new Error("Invalid story unresolved context: duplicate or already populated field");
    }
    unresolvedFields.add(field);
    return { field, question: readText(question.question, "unresolved question") };
  });
  if (CONTEXT_FIELDS.some((field) => context[field] === null && !unresolvedFields.has(field)) ||
    (characterFields.some((field) => character[field].kind === "fictional") && !unresolvedFields.has("character"))) {
    throw new Error("Story requires unresolved questions for null context and proposed fictional character details");
  }
  if (hasLocalReference) {
    const reference = readObject(rawCharacter.referenceImage, ["kind", "path"], "character referenceImage");
    if (reference.kind !== "local") throw new Error("Invalid story character referenceImage kind: expected local");
    character.referenceImage = { kind: "local", path: readText(reference.path, "character referenceImage path") };
  }
  const scenes = readObject(story.scenes, ["intro", "outro"], "scenes");
  const ids = new Set<string>();
  return {
    version: 1, recordingId, context, unresolvedContext, character,
    scenes: { intro: readScenes(scenes.intro, sourceReader, ids), outro: readScenes(scenes.outro, sourceReader, ids) },
  };
}

export function readGeneratedStory(value: unknown, input: StoryInput): Story {
  return readStory(value, input.recordingId, (raw) => {
    const source = readSource(raw);
    checkSource(source, input);
    return source;
  }, false);
}

// Saved provenance is structural only; a local image reference is metadata, not a file to open.
export function readSavedStory(value: unknown, recordingId: string): Story {
  return readStory(value, recordingId, readSource, true);
}
