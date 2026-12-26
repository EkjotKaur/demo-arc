// Turn recorded input into zoom-worthy action groups using fixed, deterministic rules.
// Timing and merging follow Cap's open-source auto-zoom rules; an LLM only approves groups later.
type Rect = [number, number, number, number];
type Point = { x: number; y: number };
type Bounds = { startMs: number; endMs: number };
type Word = Bounds & { text: string };
type Segment = Word & { id: number; words: Word[] };
type PointerEvent = { type: string; t: number; x?: number; y?: number; button?: number;
  width?: number; height?: number; rect?: Rect | null; videoRect?: Rect; typing?: boolean;
  dx?: number; dy?: number; visualViewport?: { x: number; y: number; width: number; height: number } | null };

export type PointerLog = { timeUnit: string; incomplete?: boolean; events: PointerEvent[] };
export type Transcript = { timeUnit: string; timeOrigin: string; durationMs: number; segments: Segment[] };
export type ActionType = "click" | "typing" | "selection" | "hover";
export type Action = Bounds & { type: ActionType; point: Point; rect: Rect | null; videoRect: Rect };
export type FocusPoint = { t: number; x: number; y: number };

export const RULES = {
  preMs: 600, // Cap's 300 ms plus a 300 ms lead so the spring has landed at the action.
  postMs: 2_500, // Cap: hold 2.5 s after the last action.
  mergeGapMs: 2_500, // Cap: windows this close become one zoom.
  ignoreTailMs: 1_000, // Cap: ignore actions in the final second.
  endClampMs: 800, // Cap: finish zooming out before the video ends.
  typingGapMs: 1_500,
  hoverMinMs: 650,
  hoverMaxMs: 2_000,
  scrollSplitPx: 150, // Content moved; let the reviewer judge each side separately.
  maxSpread: 0.6, // Actions farther apart than this become separate groups.
  maxGroupMs: 20_000,
  speechPauseMs: 500, // Extend a hold until the narrator pauses...
  maxHoldExtensionMs: 2_500, // ...but never by more than this.
  scales: [2, 1.8, 1.5, 1.25], // Deepest zoom that keeps the group's targets in view (OpenScreen).
  fit: 0.8,
  followZone: 0.6, // Cursor may roam this share of the zoomed view before the camera re-aims.
  followDelayMs: 200,
  followMinGapMs: 500,
} as const;

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

function contentRect(viewport?: PointerEvent): Rect {
  const rect = viewport?.videoRect;
  if (rect === undefined) return [0, 0, 1, 1];
  if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(Number.isFinite) ||
    rect[0] < 0 || rect[1] < 0 || rect[2] <= 0 || rect[3] <= 0 ||
    rect[0] + rect[2] > 1.000001 || rect[1] + rect[3] > 1.000001) {
    throw new Error("Pointer viewport has an invalid video content rectangle");
  }
  return rect;
}

// Normalize coordinates using the viewport that was active at the event, not the final viewport.
function normalize(event: PointerEvent, viewport?: PointerEvent) {
  const { x, y, rect } = event;
  const view = viewport?.visualViewport ?? { x: 0, y: 0, width: viewport?.width, height: viewport?.height };
  const { width, height } = view;
  if (!width || !height) return;
  const videoRect = contentRect(viewport);
  const pagePoint = typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)
    ? { x: (x - view.x) / width, y: (y - view.y) / height }
    : rect?.every(Number.isFinite)
      ? { x: (rect[0] + rect[2] / 2 - view.x) / width, y: (rect[1] + rect[3] / 2 - view.y) / height }
      : undefined;
  if (!pagePoint) return;
  if (pagePoint.x < 0 || pagePoint.x > 1 || pagePoint.y < 0 || pagePoint.y > 1) return;
  const point = {
    x: videoRect[0] + pagePoint.x * videoRect[2],
    y: videoRect[1] + pagePoint.y * videoRect[3],
  };
  let target: Rect | null = null;
  if (rect?.every(Number.isFinite)) {
    const left = videoRect[0] + clamp((rect[0] - view.x) / width, 0, 1) * videoRect[2];
    const top = videoRect[1] + clamp((rect[1] - view.y) / height, 0, 1) * videoRect[3];
    const right = videoRect[0] + clamp((rect[0] + rect[2] - view.x) / width, 0, 1) * videoRect[2];
    const bottom = videoRect[1] + clamp((rect[1] + rect[3] - view.y) / height, 0, 1) * videoRect[3];
    // Page-sized containers say nothing about where to look; keep only the point.
    if (right > left && bottom > top && (right - left) * (bottom - top) < 0.25) {
      target = [left, top, right - left, bottom - top];
    }
  }
  return { point, rect: target, videoRect };
}

// Read every deterministic signal: clicks, typing bursts, text selections, dwells, cursor path, and scrolling.
export function readSignals(events: PointerEvent[]) {
  const actions: Action[] = [];
  const cursor: (FocusPoint & { videoRect: Rect })[] = [];
  const wheel: { t: number; total: number }[] = [];
  let wheelTotal = 0;
  let viewport: PointerEvent | undefined;
  let dwell: { point: Point; startMs: number; videoRect: Rect } | undefined;
  let downPoint: Point | undefined;
  let pointerHeld = false;
  let dragged = false;
  let typing: Action | undefined;
  let selection: Action | undefined;
  const flushTyping = () => { if (typing) actions.push(typing); typing = undefined; };
  const flushSelection = () => { if (selection) actions.push(selection); selection = undefined; };
  for (const event of events) {
    const t = Math.round(event.t);
    if (event.type === "viewport") viewport = event;
    if (typing && t - typing.endMs > RULES.typingGapMs) flushTyping();
    if (selection && t - selection.endMs > 500) flushSelection();
    if (event.type === "wheel") {
      wheelTotal += Math.abs(event.dx ?? 0) + Math.abs(event.dy ?? 0);
      wheel.push({ t, total: wheelTotal });
    }
    if (event.type === "keydown" && event.typing) {
      const target = normalize(event, viewport);
      if (target && typing && distance(typing.point, target.point) <= 0.02) typing.endMs = t;
      else if (target) {
        // Typing moved to another field (for example after Tab): frame it separately.
        flushTyping();
        typing = { type: "typing", startMs: t, endMs: t, ...target };
      }
      continue;
    }
    if (event.type === "selection") {
      const target = normalize(event, viewport);
      if (target && selection) Object.assign(selection, { endMs: t, ...target });
      else if (target) selection = { type: "selection", startMs: t, endMs: t, ...target };
      continue;
    }
    if (event.type === "pointerdown") {
      pointerHeld = true;
      dragged = false;
      downPoint = normalize(event, viewport)?.point;
    }
    if (event.type === "pointerup") pointerHeld = false;
    if (["viewport", "leave", "pointercancel", "pagehide"].includes(event.type)) {
      pointerHeld = false;
      dragged = false;
      downPoint = undefined;
    }
    if (["viewport", "leave", "wheel", "scroll", "pointerdown", "pointerup", "pointercancel", "pagehide"].includes(event.type)) {
      dwell = undefined;
    }
    if (event.type !== "pointermove" && event.type !== "click") continue;
    const target = normalize(event, viewport);
    if (target && typeof event.x === "number") cursor.push({ t, ...target.point, videoRect: target.videoRect });
    if (pointerHeld) {
      if (downPoint && target && distance(downPoint, target.point) > 0.02) dragged = true;
      if (event.type === "pointermove") continue;
    }
    if (!target) {
      dwell = undefined;
      continue;
    }
    if (event.type === "click") {
      dwell = undefined;
      const moved = Boolean(downPoint && distance(downPoint, target.point) > 0.02);
      downPoint = undefined;
      if (event.button === 0 && !dragged && !moved) {
        actions.push({ type: "click", startMs: t, endMs: t, ...target });
      }
      dragged = false;
    } else if (!dwell || distance(dwell.point, target.point) > 0.02) {
      const dwellMs = dwell ? t - dwell.startMs : 0;
      if (dwell && dwellMs >= RULES.hoverMinMs && dwellMs <= RULES.hoverMaxMs) {
        actions.push({ type: "hover", startMs: dwell.startMs, endMs: t, point: dwell.point, rect: null, videoRect: dwell.videoRect });
      }
      dwell = { point: target.point, startMs: t, videoRect: target.videoRect };
    }
  }
  flushTyping();
  flushSelection();
  actions.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return { actions, cursor, wheel };
}

const speaking = (words: Word[], startMs: number, endMs: number) =>
  words.some((word) => word.startMs < endMs && word.endMs > startMs);

// The pixels scrolled between two moments, from the cumulative wheel log.
function scrolledBetween(wheel: { t: number; total: number }[], fromMs: number, toMs: number) {
  const totalAt = (time: number) => {
    let low = 0, high = wheel.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (wheel[mid].t <= time) low = mid + 1;
      else high = mid;
    }
    return low ? wheel[low - 1].total : 0;
  };
  return totalAt(toMs) - totalAt(fromMs);
}

function box(actions: Action[]): Rect {
  let left = 1, top = 1, right = 0, bottom = 0;
  for (const { point, rect } of actions) {
    const [x, y, w, h] = rect ?? [point.x, point.y, 0, 0];
    left = Math.min(left, x); top = Math.min(top, y);
    right = Math.max(right, x + w); bottom = Math.max(bottom, y + h);
  }
  return [left, top, right - left, bottom - top];
}

// Deepest preset zoom that still shows every target in the group with a margin.
export function zoomScale(actions: Action[]) {
  const [, , width, height] = box(actions);
  return RULES.scales.find((scale) => width + 0.04 <= RULES.fit / scale && height + 0.04 <= RULES.fit / scale)
    ?? RULES.scales.at(-1)!;
}

// Keep the zoomed view inside the recorded page (not the letterbox bars) whenever it fits.
export function clampCenter(point: Point, scale: number, videoRect: Rect): Point {
  const half = 0.5 / scale;
  const axis = (value: number, start: number, size: number) => size >= 2 * half
    ? clamp(value, start + half, start + size - half)
    : clamp(start + size / 2, half, 1 - half);
  return { x: axis(point.x, videoRect[0], videoRect[2]), y: axis(point.y, videoRect[1], videoRect[3]) };
}

export function centerOf(actions: Action[]): Point {
  const [x, y, w, h] = box(actions);
  return { x: x + w / 2, y: y + h / 2 };
}

// Group actions with Cap's padded windows, split where content scrolls or targets are far apart.
export function buildGroups(pointer: PointerLog, transcript: Transcript) {
  if (!pointer.events.some(({ type }) => type === "viewport")) {
    throw new Error("Pointer capture has no viewport data. Re-record the demo to generate automatic zooms.");
  }
  const words = transcript.segments.flatMap((segment) => segment.words);
  const signals = readSignals(pointer.events);
  const clicks = signals.actions.filter(({ type }) => type === "click");
  const actions = signals.actions.filter((action) => {
    if (action.startMs < 0 || action.startMs >= transcript.durationMs - RULES.ignoreTailMs) return false;
    if (action.type !== "hover") return true;
    // A dwell only matters while the narrator is talking and nothing was clicked nearby.
    return speaking(words, action.startMs - 300, action.endMs + 300) &&
      !clicks.some((click) => Math.abs(click.startMs - action.startMs) <= 800 ||
        Math.abs(click.startMs - action.endMs) <= 800);
  });
  const groups: { id: number; startMs: number; endMs: number; actions: Action[] }[] = [];
  for (const action of actions) {
    const startMs = Math.max(0, action.startMs - RULES.preMs);
    const endMs = action.endMs + RULES.postMs;
    const group = groups.at(-1);
    const last = group?.actions.at(-1);
    const [, , width, height] = group ? box([...group.actions, action]) : [0, 0, 0, 0];
    if (group && last && startMs - group.endMs <= RULES.mergeGapMs &&
      scrolledBetween(signals.wheel, last.endMs, action.startMs) < RULES.scrollSplitPx &&
      width <= RULES.maxSpread && height <= RULES.maxSpread &&
      action.endMs - group.startMs <= RULES.maxGroupMs) {
      group.actions.push(action);
      group.endMs = Math.max(group.endMs, endMs);
    } else {
      groups.push({ id: groups.length + 1, startMs, endMs, actions: [action] });
    }
  }
  return { groups, cursor: signals.cursor };
}

export type Group = ReturnType<typeof buildGroups>["groups"][number];
export type CursorPath = ReturnType<typeof buildGroups>["cursor"];

// Hold past the last action until the narrator pauses, within a fixed limit.
export function holdUntilPause(endMs: number, words: Word[]) {
  const limit = endMs + RULES.maxHoldExtensionMs;
  let end = endMs;
  for (const word of words) {
    if (word.endMs <= end) continue;
    if (word.startMs - end >= RULES.speechPauseMs || word.startMs >= limit) break;
    end = word.endMs;
  }
  return Math.min(end, limit);
}

// Aim at each group's targets when it starts; otherwise follow the cursor when it leaves the
// central part of the zoomed view for long enough (a dead zone, like Screen Studio and Cap).
export function focusPath(zoom: { startMs: number; endMs: number; scale: number; groups: Group[] }, cursor: CursorPath) {
  const videoRect = zoom.groups[0].actions[0].videoRect;
  const focus: FocusPoint[] = [];
  const aim = (t: number, point: Point) => {
    const { x, y } = clampCenter(point, zoom.scale, videoRect);
    const last = focus.at(-1);
    if (last && Math.abs(last.x - x) < 1e-4 && Math.abs(last.y - y) < 1e-4) return;
    if (last?.t === t) focus.pop();
    focus.push({ t, x: Math.round(x * 10_000) / 10_000, y: Math.round(y * 10_000) / 10_000 });
  };
  const aims = zoom.groups.map((group, index) => ({
    t: index ? Math.max(zoom.startMs, group.actions[0].startMs - RULES.preMs) : zoom.startMs,
    point: centerOf(group.actions),
  }));
  let nextAim = 0;
  let outsideSince: number | undefined;
  let held: FocusPoint | undefined;
  const zone = RULES.followZone * 0.5 / zoom.scale;
  // The cursor stays where it was last seen, so follow it even if no new sample arrives.
  const followHeld = (until: number) => {
    if (outsideSince === undefined || !held) return;
    const due = Math.max(outsideSince + RULES.followDelayMs, focus.at(-1)!.t + RULES.followMinGapMs);
    if (due >= until) return;
    aim(due, held);
    outsideSince = undefined;
  };
  for (const sample of cursor) {
    if (sample.t < zoom.startMs) continue;
    followHeld(Math.min(sample.t, aims[nextAim]?.t ?? Infinity, zoom.endMs));
    while (nextAim < aims.length && aims[nextAim].t <= sample.t) {
      aim(aims[nextAim].t, aims[nextAim].point);
      nextAim++;
      outsideSince = undefined;
    }
    if (sample.t >= zoom.endMs) break;
    const center = focus.at(-1)!;
    const outside = Math.abs(sample.x - center.x) > zone || Math.abs(sample.y - center.y) > zone;
    if (!outside) {
      outsideSince = undefined;
      continue;
    }
    outsideSince ??= sample.t;
    held = sample;
  }
  followHeld(Math.min(aims[nextAim]?.t ?? Infinity, zoom.endMs));
  for (; nextAim < aims.length; nextAim++) aim(aims[nextAim].t, aims[nextAim].point);
  return focus;
}

// What the reviewer sees for each group: timing, action kinds, coarse position, and nearby speech.
export function describeGroup(group: Group, transcript: Transcript) {
  const words = transcript.segments.flatMap((segment) => segment.words);
  const text = (from: number, to: number) =>
    words.filter((word) => word.startMs < to && word.endMs > from).map((word) => word.text).join(" ").slice(0, 600);
  const region = ({ x, y }: Point) =>
    `${y < 0.33 ? "top" : y < 0.67 ? "middle" : "bottom"}-${x < 0.33 ? "left" : x < 0.67 ? "center" : "right"}`;
  const size = (rect: Rect | null) => !rect ? "unknown"
    : rect[2] * rect[3] < 0.005 ? "small" : rect[2] * rect[3] < 0.05 ? "medium" : "large";
  const first = group.actions[0].startMs;
  const last = group.actions.at(-1)!.endMs;
  return {
    groupId: group.id,
    startMs: group.startMs,
    endMs: group.endMs,
    actions: group.actions.map((action) => ({
      type: action.type, atMs: action.startMs, durationMs: action.endMs - action.startMs,
      targetSize: size(action.rect), region: region(action.point),
    })),
    speechBefore: text(first - 4_000, first),
    speechDuring: text(first, last + 1_000),
    speechAfter: text(last + 1_000, last + 4_000),
  };
}
