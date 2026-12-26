import type { formatTranscript } from "../step-1-transcribe/transcribe.ts";
import type { applyRewrites } from "../step-3-rewrite-script/rewrite-script.ts";

type NonEmpty<T> = [T, ...T[]];
type RecordingArtifact = {
  timeUnit: "ms";
  timeOrigin: "recording";
  durationMs: number;
};

export type StoryBriefing = {
  product?: string;
  audience?: string;
  userGoal?: string;
  problem?: string;
  character?: string;
};

// Both artifacts must belong to this recording; their segment IDs/slots stay unchanged.
export type StoryInput = {
  recordingId: string;
  transcript: RecordingArtifact & ReturnType<typeof formatTranscript>;
  script: RecordingArtifact & {
    model: string;
    segments: ReturnType<typeof applyRewrites>;
  };
  briefing?: StoryBriefing;
};

// These timestamps locate evidence on the recording clock, not the future story audio.
export type StorySegmentReference = {
  kind: "segment";
  artifact: "transcript" | "script";
  segmentId: number;
  timeUnit: "ms";
  timeOrigin: "recording";
  startMs: number;
  endMs: number;
};

export type StorySource =
  | StorySegmentReference
  | { kind: "briefing"; field: keyof StoryBriefing };

// A source link records provenance, not proof that the text is factually supported.
export type SuppliedStoryText = {
  kind: "supplied";
  text: string;
  sources: NonEmpty<StorySource>;
};

export type StoryText =
  | SuppliedStoryText
  | { kind: "fictional"; text: string };

export type StoryContext = {
  product: SuppliedStoryText | null;
  audience: SuppliedStoryText | null;
  userGoal: SuppliedStoryText | null;
  problem: SuppliedStoryText | null;
  demonstratedSolution: SuppliedStoryText | null;
  supportedOutcome: SuppliedStoryText | null;
};

export type StoryCharacter = {
  name: StoryText;
  role: StoryText;
  appearance: StoryText;
  situation: StoryText;
  // Local-only identifier/path; this contract does not read or upload the image.
  referenceImage?: { kind: "local"; path: string };
};

export type StoryScene = {
  // Opaque storyboard identifier, not a filename or path component.
  id: string;
  narration: NonEmpty<StoryText>;
  overlayText: StoryText[];
  // Illustration direction for the shared character, not factual on-screen copy.
  visualDescription: string;
};

export type Story = {
  version: 1;
  recordingId: string;
  context: StoryContext;
  unresolvedContext: { field: keyof StoryContext | "character"; question: string }[];
  character: StoryCharacter;
  scenes: {
    intro: NonEmpty<StoryScene>;
    outro: NonEmpty<StoryScene>;
  };
};
