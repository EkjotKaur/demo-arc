import assert from "node:assert/strict";
import { test } from "node:test";
import type { Story, StoryInput, StorySegmentReference } from "./contract.ts";

// Synthetic offline data, not a claim about a real recording or product.
const input: StoryInput = {
  recordingId: "offline-example",
  transcript: {
    timeUnit: "ms", timeOrigin: "recording", durationMs: 8_000,
    model: "offline-example",
    segments: [{
      id: 1, startMs: 500, endMs: 3_000,
      text: "Open the saved design and change the heading.",
      words: [],
    }],
  },
  script: {
    timeUnit: "ms", timeOrigin: "recording", durationMs: 8_000,
    model: "offline-example",
    segments: [{
      id: 1, startMs: 500, endMs: 3_000,
      originalText: "Open the saved design and change the heading.",
      text: "Open the saved design and change the heading.",
      zoomIds: [],
    }],
  },
  briefing: {
    audience: "Designers",
    userGoal: "Update a heading in a saved design.",
    problem: "The heading needs revised wording.",
  },
};

const source: StorySegmentReference = {
  kind: "segment", artifact: "script", segmentId: 1,
  timeUnit: "ms", timeOrigin: "recording", startMs: 500, endMs: 3_000,
};

const story: Story = {
  version: 1,
  recordingId: input.recordingId,
  context: {
    product: null,
    audience: {
      kind: "supplied", text: "Designers",
      sources: [{ kind: "briefing", field: "audience" }],
    },
    userGoal: {
      kind: "supplied", text: "Update a heading in a saved design.",
      sources: [{ kind: "briefing", field: "userGoal" }],
    },
    problem: {
      kind: "supplied", text: "The heading needs revised wording.",
      sources: [{ kind: "briefing", field: "problem" }],
    },
    demonstratedSolution: {
      kind: "supplied", text: "Open the saved design and change the heading.",
      sources: [source],
    },
    supportedOutcome: null,
  },
  unresolvedContext: [
    { field: "product", question: "What is the product name?" },
    { field: "supportedOutcome", question: "What result does the recording actually demonstrate?" },
    { field: "character", question: "Is this proposed fictional persona appropriate?" },
  ],
  character: {
    name: { kind: "fictional", text: "Alex" },
    role: {
      kind: "supplied", text: "A designer representing the supplied audience.",
      sources: [{ kind: "briefing", field: "audience" }],
    },
    appearance: { kind: "fictional", text: "Short dark hair, green shirt, silver laptop." },
    situation: { kind: "fictional", text: "Alex is unsure which wording to use before a review." },
    referenceImage: { kind: "local", path: "story-assets/alex-reference.png" },
  },
  scenes: {
    intro: [{
      id: "intro-1",
      narration: [
        { kind: "fictional", text: "Alex is preparing a design review and weighing the wording." },
        {
          kind: "supplied", text: "The heading needs revised wording.",
          sources: [{ kind: "briefing", field: "problem" }],
        },
      ],
      overlayText: [{
        kind: "supplied", text: "Revise the heading",
        sources: [{ kind: "briefing", field: "userGoal" }],
      }],
      visualDescription: "Alex in the established green shirt pauses at the silver laptop; no UI text.",
    }],
    outro: [{
      id: "outro-1",
      narration: [{
        kind: "supplied", text: "The demo walks through opening a saved design and changing its heading.",
        sources: [source],
      }, {
        kind: "fictional", text: "Back at the same desk, Alex is ready to try those steps.",
      }],
      overlayText: [],
      visualDescription: "The same Alex and laptop, now in an attentive pose; do not depict a verified result.",
    }],
  },
};

test("the typed story example is JSON-safe and retains recording-relative evidence", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(story)), story);
  assert.equal(story.recordingId, input.recordingId);
  const segment = input.script.segments.find(({ id }) => id === source.segmentId);
  assert.ok(segment);
  assert.equal(source.startMs, segment.startMs);
  assert.equal(source.endMs, segment.endMs);
  assert.equal(segment.id, input.transcript.segments[0].id);
  assert.equal(story.context.supportedOutcome, null);
  assert.equal(story.character.name.kind, "fictional");
  assert.equal(story.scenes.intro.length, 1);
  assert.equal(story.scenes.outro.length, 1);
});
