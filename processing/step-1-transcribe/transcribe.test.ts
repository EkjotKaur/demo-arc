// Verify that our JSON preserves AssemblyAI's boundaries without calling the API.
import assert from "node:assert/strict";
import { test } from "node:test";
import { formatTranscript } from "./transcribe.ts";

test("preserves sentence boundaries, word timings, and gaps from AssemblyAI", () => {
  const { segments } = formatTranscript(9_000, {
    sentences: [
      {
        text: "Start here.", start: 120, end: 6450, confidence: 0.99, speaker: null,
        words: [
          { text: "Start", start: 120, end: 450, confidence: 0.99, speaker: null },
          { text: "here.", start: 6100, end: 6450, confidence: 0.99, speaker: null },
        ],
      },
      {
        text: "Done.", start: 8050, end: 8600, confidence: 0.99, speaker: null,
        words: [{ text: "Done.", start: 8050, end: 8600, confidence: 0.99, speaker: null }],
      },
    ],
  });
  assert.deepEqual(segments, [
    {
      id: 1, text: "Start here.", startMs: 120, endMs: 6450,
      words: [
        { text: "Start", startMs: 120, endMs: 450 },
        { text: "here.", startMs: 6100, endMs: 6450 },
      ],
    },
    {
      id: 2, text: "Done.", startMs: 8050, endMs: 8600,
      words: [{ text: "Done.", startMs: 8050, endMs: 8600 }],
    },
  ]);
});
