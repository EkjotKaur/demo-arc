// Exercise the rewrite contract without writing files or contacting the OpenAI.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyRewrites, prepareSegments, rewriteLine, rewriteScript } from "./rewrite-script.ts";

const transcript = {
  timeUnit: "ms", timeOrigin: "recording", durationMs: 8_000,
  segments: [
    { id: 1, startMs: 500, endMs: 2_500, text: "Um, open Reports." },
    { id: 2, startMs: 3_200, endMs: 6_000, text: "And select the last seven days." },
  ],
};
// Both files use the recording clock, so action 2_000 is 1_500 ms after line 1 starts.
const zooms = {
  timeUnit: "ms", timeOrigin: "recording",
  zooms: [
    { id: 12, segmentId: 1, actionMs: 2_000 },
    { id: 18, segmentId: null, actionMs: 7_000 },
  ],
};

test("sends the whole script to the gateway with its virtual key", async (t) => {
  const prepared = prepareSegments(transcript, zooms).prepared.slice(0, 1);
  const fetchMock = t.mock.method(globalThis, "fetch", async (...[url, init]: Parameters<typeof fetch>) => {
    assert.equal(url, "https://api.openai.com/v1/chat/completions");
    assert.equal(init?.method, "POST");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-gateway-key");
    if (typeof init?.body !== "string") throw new Error("Missing request body");
    assert.equal(JSON.parse(init.body).model, "gpt-6.2-sol");
    return Response.json({
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ rewrites: [{ segmentId: 1, text: "Open Reports." }] }) } }],
    });
  });
  assert.deepEqual(await rewriteScript(prepared, "test-gateway-key"), [
    { ...transcript.segments[0], originalText: "Um, open Reports.", text: "Open Reports.", zoomIds: [12] },
  ]);
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("sends relative cue times without geometry and preserves slots even when model output is reordered", () => {
  const { durationMs, prepared } = prepareSegments(transcript, zooms);
  assert.equal(durationMs, 8_000);
  assert.deepEqual(prepared[0].input, {
    segmentId: 1, text: "Um, open Reports.", durationMs: 2_000, targetWordCount: 5,
    zoomActions: [{ actionOffsetMs: 1_500 }],
  });
  assert.deepEqual(prepared[1].input.zoomActions, []);
  assert.deepEqual(applyRewrites(prepared, {
    rewrites: [{ segmentId: 2, text: "Select the last seven days." }, { segmentId: 1, text: "Open Reports." }],
  }), [
    { ...transcript.segments[0], originalText: "Um, open Reports.", text: "Open Reports.", zoomIds: [12] },
    {
      ...transcript.segments[1], originalText: "And select the last seven days.",
      text: "Select the last seven days.", zoomIds: [],
    },
  ]);
});

test("rejects unmatched zoom links and missing, duplicate, unknown, or blank rewrites", () => {
  const { prepared } = prepareSegments(transcript, zooms);
  assert.throws(() => prepareSegments(transcript, {
    ...zooms, zooms: [{ id: 12, segmentId: 99, actionMs: 2_000 }],
  }), /unknown segment ID/);
  const first = { segmentId: 1, text: "Open Reports." };
  assert.throws(() => applyRewrites(prepared, { rewrites: [first] }), /omitted segment 2/);
  for (const invalid of [first, { segmentId: 99, text: "Extra." }, { segmentId: 2, text: " " }]) {
    assert.throws(() => applyRewrites(prepared, { rewrites: [first, invalid] }), /unknown, duplicate, or empty/);
  }
});

test("asks for a line rewrite with its timing problem and a fitting word count", async (t) => {
  t.mock.method(globalThis, "fetch", async (...[, init]: Parameters<typeof fetch>) => {
    assert.deepEqual(JSON.parse(JSON.parse(String(init?.body)).messages[1].content), {
      currentLine: "Open the Reports page now.", problem: "Read aloud it took 1.6 s, but its slot is 1.0 s: 60% too long.",
      targetWordCount: 3, originalWords: "Um, open Reports.",
    });
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ text: " Open Reports. " }) } }] });
  });
  assert.equal(await rewriteLine({
    originalText: "Um, open Reports.", text: "Open the Reports page now.", slotMs: 1_000, spokenMs: 1_600,
  }, "key"), "Open Reports.");
});
