// Verify the fixed zoom rules and the reviewer contract without making API calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildGroups, focusPath, zoomScale, type PointerLog, type Transcript } from "./candidates.ts";
import { assembleZooms, review, reviewPayload, validateDecisions, type Decision } from "./classify-zoom.ts";

const viewport = { type: "viewport", t: 0, width: 1_000, height: 1_000 };
const words = (text: string, startMs: number) => text.split(" ").map((word, index) =>
  ({ text: word, startMs: startMs + index * 300, endMs: startMs + index * 300 + 250 }));
const transcript: Transcript = {
  timeUnit: "ms", timeOrigin: "recording", durationMs: 30_000,
  segments: [
    { id: 1, text: "Open the report here.", startMs: 900, endMs: 2_150, words: words("Open the report here.", 900) },
    { id: 2, text: "Now look at the total and the chart.", startMs: 8_000, endMs: 10_400,
      words: words("Now look at the total and the chart.", 8_000) },
  ],
};
const log = (...events: PointerLog["events"]): PointerLog => ({ timeUnit: "ms", events: [viewport, ...events] });
const click = (t: number, x: number, y: number) => ({ type: "click", t, x, y, button: 0 });
const decide = (groupId: number, zoom: boolean): Decision => ({ groupId, zoom });

test("groups nearby actions, splits on scrolling or distance, and ignores the final second", () => {
  const { groups } = buildGroups(log(
    click(1_000, 100, 100), click(2_500, 150, 120),
    { type: "wheel", t: 3_000, x: 150, y: 120, dx: 0, dy: 400 },
    click(3_500, 150, 130),
    click(5_000, 900, 900),
    click(19_500, 500, 500),
  ), { ...transcript, durationMs: 20_000 });
  assert.deepEqual(groups.map(({ actions }) => actions.length), [2, 1, 1]);
  assert.deepEqual([groups[0].startMs, groups[0].endMs], [400, 5_000]);
});

test("starts a new typing action when typing moves to another field", () => {
  const key = (t: number, rect: [number, number, number, number]) => ({ type: "keydown", t, typing: true, rect });
  const { groups } = buildGroups(log(
    key(1_000, [100, 100, 200, 30]), key(1_300, [100, 100, 200, 30]), key(1_600, [100, 600, 200, 30]),
  ), transcript);
  const typing = groups.flatMap(({ actions }) => actions);
  assert.deepEqual(typing.map(({ startMs, endMs }) => [startMs, endMs]), [[1_000, 1_300], [1_600, 1_600]]);
});

test("keeps narrated hovers away from clicks and drops silent ones", () => {
  const { groups } = buildGroups(log(
    { type: "pointermove", t: 8_200, x: 600, y: 600 },
    { type: "pointermove", t: 9_200, x: 300, y: 300 },
    { type: "pointermove", t: 15_000, x: 600, y: 600 },
    { type: "pointermove", t: 16_000, x: 300, y: 300 },
  ), transcript);
  assert.deepEqual(groups.map(({ actions }) => [actions[0].type, actions[0].startMs]), [["hover", 8_200]]);
});

test("zooms as deep as the targets allow", () => {
  const { groups } = buildGroups(log(click(1_000, 100, 100), click(1_500, 200, 200)), transcript);
  assert.equal(zoomScale(groups[0].actions), 2);
  const wide = buildGroups(log(click(1_000, 100, 100), click(1_500, 500, 500)), transcript);
  assert.equal(zoomScale(wide.groups[0].actions), 1.8);
});

test("requires one decision per group, in order", () => {
  const { groups } = buildGroups(log(click(1_000, 100, 100), click(9_000, 800, 800)), transcript);
  assert.deepEqual(validateDecisions({ decisions: [decide(1, true), decide(2, false)] }, groups),
    [decide(1, true), decide(2, false)]);
  for (const decisions of [
    [decide(1, true)],
    [decide(2, false), decide(1, true)],
    [decide(1, true), { groupId: 2, zoom: "no" }],
  ]) assert.throws(() => validateDecisions({ decisions }, groups), /exactly one|out of order|invalid decision/);
});

test("asks the gateway for strict schema output", async (t) => {
  const { groups } = buildGroups(log(click(1_000, 100, 100)), transcript);
  const fetchMock = t.mock.method(globalThis, "fetch", async (...[url, init]: Parameters<typeof fetch>) => {
    assert.equal(url, "https://api.openai.com/v1/chat/completions");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-gateway-key");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, "gpt-6.2-sol");
    assert.equal(body.response_format.json_schema.strict, true);
    const payload = JSON.parse(body.messages[1].content);
    assert.equal(payload.groups[0].speechDuring, "Open the report here.");
    assert.equal(payload.groups[0].actions[0].region, "top-left");
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ decisions: [decide(1, true)] }) } }] });
  });
  assert.deepEqual(await review(reviewPayload(groups, transcript), groups, "test-gateway-key"), [decide(1, true)]);
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("merges neighboring approved groups, zooms out across skipped ones, and holds until a pause", () => {
  const { groups, cursor } = buildGroups(log(
    click(1_000, 100, 100), click(4_800, 900, 900), click(8_000, 100, 800), click(12_000, 120, 820),
    click(18_000, 500, 500),
  ), transcript);
  assert.equal(groups.length, 4);
  const zooms = assembleZooms(groups, [decide(1, true), decide(2, true), decide(3, false), decide(4, true)],
    transcript, cursor);
  assert.equal(zooms.length, 2); // Groups 1 and 2 merge; group 4 stands alone.
  assert.equal(zooms[0].segmentId, 1);
  // The camera pans from the first group to the second within one zoom.
  assert.deepEqual(zooms[0].focus.map(({ t }) => t), [400, 4_200]);
  assert.equal(zooms[0].endMs, 7_300);
  // A skipped group right after an approved one still ends the zoom.
  const skipped = buildGroups(log(click(1_000, 100, 100), click(2_000, 900, 900)), transcript);
  const [early] = assembleZooms(skipped.groups, [decide(1, true), decide(2, false)], transcript, skipped.cursor);
  assert.equal(early.endMs, 1_400);
  // Narration continues past the default hold, so the zoom stays until the speaker pauses.
  const narrated = buildGroups(log(click(7_000, 500, 500)), transcript);
  const [held] = assembleZooms(narrated.groups, [decide(1, true)], transcript, narrated.cursor);
  assert.equal(held.endMs, 10_350);
});

test("follows the cursor once it stays outside the central view, even after it stops moving", () => {
  const { groups, cursor } = buildGroups(log(
    click(1_000, 300, 300),
    { type: "pointermove", t: 1_600, x: 340, y: 300 },
    { type: "pointermove", t: 2_000, x: 600, y: 300 },
  ), transcript);
  const focus = focusPath({ startMs: 400, endMs: 3_500, scale: 2, groups }, cursor);
  assert.deepEqual(focus, [{ t: 400, x: 0.3, y: 0.3 }, { t: 2_200, x: 0.6, y: 0.3 }]);
});
