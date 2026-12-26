// Animate the screen and cursor, and apply the chosen caption settings.
import { createTimeline } from "animejs";
import { cameraPath, cameraTransform, storyOverlays, type EditorProject } from "./project.ts";
import type { Settings } from "./project.ts";

export function mount(project: EditorProject, values: Settings, mode: "preview" | "render" = "render") {
  for (const overlay of storyOverlays(project)) {
    const text = document.querySelector(`#${overlay.id} span`);
    const value = values[overlay.id];
    if (text) text.textContent = typeof value === "string" ? value.trim() : overlay.text;
  }
  const camera = document.querySelector<HTMLElement>("#camera")!;
  const cursor = document.querySelector<HTMLElement>("#cursor")!;
  const captions = document.querySelector<HTMLElement>("#captions")!;
  const timeline = createTimeline({ autoplay: false });
  // A finite clock also covers recordings with no selected zooms or overlays.
  timeline.add({ clock: 0 }, { clock: 1, duration: project.durationMs, ease: "linear" }, 0);
  const effects = project.zooms.filter((zoom) => values[`zoom${zoom.id}`] !== false);
  const zooms = effects.filter((zoom) => !zoom.kind || zoom.kind === "Zoom" || zoom.kind === "Pan");
  const path = cameraPath(zooms, project.durationMs);
  const cameraFrames = path.slice(1).map((frame, index) => ({
    ...cameraTransform(frame, project.width, project.height), duration: frame.t - path[index].t, ease: "linear",
  }));
  const blurFrames: { to: string; duration: number; ease: string }[] = [];
  const opacityFrames: { to: number; duration: number; ease: string }[] = [];
  let blurTime = 0;
  const blur = values.zoomStyle === "Blur" ? "blur(3px)" : "blur(0px)";
  // Blur briefly while the camera moves in and out of each zoom.
  for (const { startMs: start, endMs: end } of zooms) {
    const ramp = Math.min(450, (end - start) / 3);
    blurFrames.push(
      { to: "blur(0px)", duration: Math.max(0, start - blurTime), ease: "linear" },
      { to: blur, duration: ramp / 2, ease: "inOut(2)" },
      { to: "blur(0px)", duration: ramp / 2, ease: "inOut(2)" },
      { to: "blur(0px)", duration: end - start - 2 * ramp, ease: "linear" },
      { to: blur, duration: ramp / 2, ease: "inOut(2)" },
      { to: "blur(0px)", duration: ramp / 2, ease: "inOut(2)" },
    );
    blurTime = end + ramp;
  }
  let effectTime = 0;
  for (const zoom of effects) {
    const start = zoom.startMs;
    const end = zoom.endMs;
    const ramp = Math.min(zoom.transitionMs ?? 450, (end - start) / 3);
    const ease = zoom.easing === "Linear" ? "linear" : zoom.easing === "Snappy" ? "out(4)" : "inOut(3)";
    const faded = zoom.kind === "Fade" ? 0.25 : 1;
    opacityFrames.push(
      { to: 1, duration: Math.max(0, start - effectTime), ease: "linear" },
      { to: faded, duration: ramp, ease },
      { to: faded, duration: end - start - 2 * ramp, ease: "linear" },
      { to: 1, duration: ramp, ease },
    );
    if (zoom.kind === "Spotlight") {
      const spot = document.querySelector<HTMLElement>(`#spotlight-${zoom.id}`);
      if (spot) timeline.add(spot, { opacity: [
        { to: 0, duration: start }, { to: 1, duration: ramp },
        { to: 1, duration: end - start - 2 * ramp }, { to: 0, duration: ramp },
      ], ease }, 0);
    }
    effectTime = end;
  }
  blurFrames.push({ to: "blur(0px)", duration: Math.max(0, project.durationMs - blurTime), ease: "linear" });
  // One animation per property avoids future tweens overwriting earlier ones on backward seeks.
  const first = cameraTransform(path[0], project.width, project.height);
  timeline.add(camera, { keyframes: [{ ...first, duration: 0, ease: "linear" }, ...cameraFrames] }, 0);
  timeline.add(camera, { filter: blurFrames }, 0);
  if (opacityFrames.length) {
    opacityFrames.push({ to: 1, duration: Math.max(0, project.durationMs - effectTime), ease: "linear" });
    timeline.add(camera, { opacity: opacityFrames }, 0);
  }
  const root = document.querySelector<HTMLElement>("#demo");
  root?.style.setProperty("--cursor-size", `${project.height * Number(values.cursorSize ?? 5) / 100}px`);
  root?.style.setProperty("--cursor-color", String(values.cursorColor ?? "#a3ff12"));
  cursor.dataset.style = String(values.cursorStyle ?? "Original");
  if (mode === "render") {
    const cursorFrames: { translateX: number; translateY: number; opacity: number; duration: number; ease: string }[] = [];
    let previous = { t: 0, x: 0, y: 0, visible: false };
    for (const sample of project.cursor) {
      const visible = previous.visible && values.cursorStyle !== "Original";
      cursorFrames.push({
        translateX: (previous.visible && sample.visible ? sample.x : previous.x) * project.width,
        translateY: (previous.visible && sample.visible ? sample.y : previous.y) * project.height,
        opacity: visible ? 1 : 0, duration: sample.t - previous.t, ease: "linear",
      }, {
        translateX: sample.x * project.width, translateY: sample.y * project.height,
        opacity: sample.visible && values.cursorStyle !== "Original" ? 1 : 0, duration: 0, ease: "linear",
      });
      previous = sample;
    }
    cursorFrames.push({
      translateX: previous.x * project.width, translateY: previous.y * project.height,
      opacity: previous.visible && values.cursorStyle !== "Original" ? 1 : 0,
      duration: project.durationMs - previous.t, ease: "linear",
    });
    timeline.add(cursor, { keyframes: cursorFrames }, 0);
  }
  if (values.clickRipple === true) {
    project.cursor.filter((sample) => sample.click && sample.visible).forEach((sample, index) => {
      const ripple = document.querySelector<HTMLElement>(`#ripple-${index}`);
      if (ripple) timeline.add(ripple, { keyframes: [
        { opacity: 0, scale: 0.3, duration: sample.t },
        { opacity: 0.9, scale: 0.4, duration: 1 },
        { opacity: 0, scale: 2, duration: Math.min(500, project.durationMs - sample.t) },
      ], translateX: "-50%", translateY: "-50%", ease: "out(2)" }, 0);
    });
  }
  captions.dataset.style = String(values.captionStyle ?? "Clean");
  captions.dataset.position = String(values.captionPosition ?? "Bottom");
  captions.style.visibility = values.captionsEnabled === true ? "visible" : "hidden";
  if (values.captionSize !== undefined) captions.style.fontSize = `${project.height * Number(values.captionSize) / 100}px`;
  project.captions.forEach((cue, index) => {
    const span = document.querySelector<HTMLElement>(`#caption-${index + 1} span`);
    if (!span) return;
    const color = String(values.captionColor ?? "#ffffff");
    span.style.color = color === "#ffffff" && values.captionStyle === "Contrast" ? "#101218"
      : color === "#ffffff" && values.captionStyle === "Neon" ? "#b6ff63" : color;
    if (["Boxed", "Neon", "Editorial"].includes(String(values.captionStyle))) {
      span.style.backgroundColor = String(values.captionBackground ?? "#101218");
    }
    const ramp = values.captionAnimation === "Fade" || values.captionAnimation === "Slide"
      ? Math.min(180, (cue.endMs - cue.startMs) / 3) : 0;
    timeline.add(span, { keyframes: [
      { opacity: [0, 0], translateY: values.captionAnimation === "Slide" ? project.height * 0.025 : 0, duration: cue.startMs },
      { opacity: 1, translateY: 0, duration: ramp },
      { opacity: 1, translateY: 0, duration: cue.endMs - cue.startMs - ramp * 2 },
      { opacity: 0, translateY: 0, duration: ramp },
      { opacity: [0, 0], translateY: 0, duration: project.durationMs - cue.endMs },
    ], ease: "out(2)" }, 0);
  });
  if (mode === "render") return timeline;
  const seek = timeline.seek.bind(timeline);
  const preview = {
    seek(time: number) {
      seek(time);
      const t = Math.max(0, Math.min(time, project.durationMs));
      let low = 0;
      let high = project.cursor.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (project.cursor[mid].t <= t) low = mid + 1;
        else high = mid;
      }
      const previous = low > 0 ? project.cursor[low - 1] : undefined;
      const next = project.cursor[low];
      let x = previous?.x ?? 0;
      let y = previous?.y ?? 0;
      if (previous && next && previous.visible && next.visible) {
        const progress = (t - previous.t) / (next.t - previous.t);
        x += (next.x - x) * progress;
        y += (next.y - y) * progress;
      }
      cursor.style.transform = `translate(${x * project.width}px, ${y * project.height}px)`;
      cursor.style.opacity = previous?.visible && values.cursorStyle !== "Original" ? "1" : "0";
      return preview;
    },
    cancel() { timeline.cancel(); return preview; },
    revert() { timeline.revert(); return preview; },
  };
  return preview;
}
