// Regeneration is explicit: build a private video-timeline draft, then publish it atomically.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { PollyClient, SynthesizeSpeechCommand } from "@aws-sdk/client-polly";
import { demoRange, type EditorProject } from "./project.ts";

export type Regenerate = (
  project: EditorProject, output: string, onLog: (message: string) => void, signal: AbortSignal,
) => Promise<VoiceResult>;
// failures lists captions whose new speech could not be generated; their previous narration is kept.
export type VoiceResult = EditorProject & { failures?: string[] };
type Generate = (text: string, signal: AbortSignal) => Promise<Buffer>;
type StagedGenerate = (text: string, signal: AbortSignal, scratch: string) => Promise<Buffer>;

const RATE = 24_000;
const MAX_DURATION_MS = 2 * 60 * 60 * 1_000;
const MAX_SPEECH_BYTES = 10 * 60 * RATE * 2;
const run = promisify(execFile);
const milliseconds = (value: number) => Number.isSafeInteger(value) && value >= 0;

async function ffmpeg(args: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  try {
    await run("ffmpeg", ["-nostdin", "-v", "error", "-y", ...args], {
      signal, timeout: 120_000, maxBuffer: 64 * 1_024,
    });
  } catch {
    signal.throwIfAborted();
    throw new Error("Voice-over audio processing failed; verify ffmpeg is installed and the audio is valid.");
  }
}

function validPcm(audio: Buffer) {
  if (!Buffer.isBuffer(audio) || !audio.length || audio.length % 2 || audio.length > MAX_SPEECH_BYTES) {
    throw new Error("Expected nonempty 24 kHz mono PCM (at most ten minutes per caption).");
  }
}

async function boundedPcm(path: string) {
  const size = (await stat(path)).size;
  if (!size || size % 2 || size > MAX_SPEECH_BYTES) throw new Error("Invalid or oversized decoded speech.");
  return readFile(path);
}

async function pollySpeech(client: PollyClient, text: string, signal: AbortSignal, scratch: string) {
  const timed = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  try {
    timed.throwIfAborted();
    const response = await client.send(new SynthesizeSpeechCommand({
      Engine: "generative", VoiceId: "Tiffany", OutputFormat: "ogg_vorbis",
      SampleRate: String(RATE), TextType: "text", Text: text,
    }), { abortSignal: timed });
    if (!response.AudioStream) throw new Error("Missing speech");
    const reader = response.AudioStream.transformToWebStream().getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    const cancel = () => { void reader.cancel().catch(() => {}); };
    timed.addEventListener("abort", cancel, { once: true });
    try {
      timed.throwIfAborted();
      while (true) {
        const { done, value } = await reader.read();
        timed.throwIfAborted();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_SPEECH_BYTES) throw new Error("Oversized speech");
        chunks.push(Buffer.from(value));
      }
    } finally {
      await reader.cancel().catch(() => {});
      timed.removeEventListener("abort", cancel);
      reader.releaseLock();
    }
    if (!size) throw new Error("Empty speech");
    const encoded = join(scratch, "speech.ogg");
    const decoded = join(scratch, "speech.pcm");
    await writeFile(encoded, Buffer.concat(chunks), { signal: timed });
    await ffmpeg(["-f", "ogg", "-i", encoded, "-ar", String(RATE), "-ac", "1",
      "-f", "s16le", "-fs", String(MAX_SPEECH_BYTES + 2), decoded], timed);
    return await boundedPcm(decoded);
  } catch (error) {
    signal.throwIfAborted();
    if (timed.aborted) throw new Error("Amazon Polly timed out after 120 seconds.");
    const name = error instanceof Error ? error.name : "";
    if (/ExpiredToken/iu.test(name)) {
      throw new Error("Amazon Polly credentials have expired; refresh your AWS session credentials, then restart the editor.");
    }
    if (/Credentials|UnrecognizedClient|InvalidClientToken|AccessDenied/iu.test(name)) {
      throw new Error("Amazon Polly credentials or permissions are unavailable; configure the standard AWS credential chain and polly:SynthesizeSpeech access.");
    }
    if ((error instanceof Error && /region/iu.test(error.message)) || /InvalidSignature/iu.test(name)) {
      throw new Error("Amazon Polly region is missing or unsupported; configure AWS_REGION with a region supporting generative Tiffany.");
    }
    throw new Error("Amazon Polly speech generation or decoding failed; check region support, credentials, and ffmpeg.");
  }
}

const bytes = (ms: number) => Math.round(ms) * RATE / 1_000 * 2;

// Captions the current voice-over was built from, or undefined when unknown.
function baselineCues(project: EditorProject) {
  try {
    const cues = JSON.parse(project.voiceSignature ?? "") as unknown;
    if (Array.isArray(cues) && cues.every((cue) => Array.isArray(cue) && cue.length === 3 &&
      milliseconds(cue[0]) && milliseconds(cue[1]) && typeof cue[2] === "string")) return cues as [number, number, string][];
  } catch {}
  return undefined;
}

// Place the current voice-over on the video timeline; false when there is no audio to reuse.
async function existingNarration(project: EditorProject, assets: string, timeline: Buffer, scratch: string, signal: AbortSignal) {
  const source = join(assets, project.audioFile ?? "voiceover.wav");
  try { await stat(source); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const decoded = join(scratch, "existing.pcm");
  await ffmpeg(["-i", source, "-ar", String(RATE), "-ac", "1", "-f", "s16le", decoded], signal);
  const audio = await readFile(decoded);
  const from = bytes(project.audioTrimMs);
  audio.subarray(from, Math.min(audio.length, from + bytes(project.audioDurationMs))).copy(timeline, bytes(project.audioStartMs));
  return true;
}

async function regenerate(
  project: EditorProject, output: string, onLog: (message: string) => void, signal: AbortSignal,
  generate: StagedGenerate,
): Promise<VoiceResult> {
  signal.throwIfAborted();
  if (!milliseconds(project.durationMs) || !project.durationMs || project.durationMs > MAX_DURATION_MS ||
    !project.captions.length || project.captions.length > 10_000) {
    throw new Error("Voice-over requires captions and a video no longer than two hours (at most 10,000 captions).");
  }
  const captions = project.captions.map((caption) => ({ ...caption }));
  for (const [index, caption] of captions.entries()) {
    if (!milliseconds(caption.startMs) || !milliseconds(caption.endMs) ||
      caption.startMs >= caption.endMs || caption.endMs > project.durationMs ||
      caption.startMs < (captions[index - 1]?.endMs ?? 0) ||
      typeof caption.text !== "string" || !caption.text.trim() || caption.text.length > 3_000) {
      throw new Error(`Caption ${index + 1}: expected ordered, non-overlapping video times and 1–3000 characters.`);
    }
  }
  const destination = resolve(output);
  const scratch = await mkdtemp(join(dirname(destination), ".voiceover-"));
  try {
    const timeline = Buffer.alloc(project.durationMs * RATE / 1_000 * 2);
    // Keep narration for unchanged captions; only synthesize captions whose text or timing changed.
    const baseline = baselineCues(project);
    const reuse = !!baseline && await existingNarration(project, dirname(destination), timeline, scratch, signal);
    const same = (cue: [number, number, string], caption: { startMs: number; endMs: number; text: string }) =>
      cue[0] === caption.startMs && cue[1] === caption.endMs && cue[2] === caption.text;
    const changed = new Set(captions.flatMap((caption, index) =>
      reuse && baseline!.some((cue) => same(cue, caption)) ? [] : [index]));
    const demo = demoRange(project);
    const windowEnd = (index: number) => captions[index + 1]?.startMs ?? demo.end;
    if (reuse) onLog(`Keeping ${captions.length - changed.size} unchanged captions; generating ${changed.size}.`);
    const failures: string[] = [];
    const failed = new Set<number>();
    const results = new Map<number, Buffer>();
    for (const [index, caption] of captions.entries()) {
      signal.throwIfAborted();
      if (!changed.has(index)) continue;
      const label = `Caption ${index + 1} (${caption.startMs}–${caption.endMs} ms)`;
      onLog(`Generating ${label.toLowerCase()}.`);
      let audio: Buffer;
      try {
        audio = await generate(caption.text, signal, scratch);
        signal.throwIfAborted();
        validPcm(audio);
        const endMs = windowEnd(index);
        const available = (endMs - caption.startMs) * RATE / 1_000 * 2;
        if (audio.length > available) {
          const speed = audio.length / available;
          if (speed > 1.1) throw new Error("Speech cannot fit before the next caption or video end, even at 1.1× speed; shorten or retime this caption.");
          const source = join(scratch, "tempo-source.pcm");
          const fitted = join(scratch, "tempo-fitted.pcm");
          await writeFile(source, audio, { signal });
          for (const tempo of speed < 1.1 ? [speed, 1.1] : [speed]) {
            onLog(`Fitting ${label.toLowerCase()} at ${tempo.toFixed(3)}× speed.`);
            await ffmpeg(["-f", "s16le", "-ar", String(RATE), "-ac", "1", "-i", source,
              "-af", `atempo=${tempo}`, "-f", "s16le", fitted], signal);
            audio = await boundedPcm(fitted);
            if (audio.length <= available) break;
            // atempo may leave a short quiet tail. Never discard spoken samples to meet a window.
            let quiet = audio.length - available <= RATE * 2 * 0.05;
            for (let offset = available; quiet && offset < audio.length; offset += 2) {
              if (Math.abs(audio.readInt16LE(offset)) > 64) quiet = false;
            }
            if (quiet) {
              audio = audio.subarray(0, available);
              break;
            }
            if (tempo === 1.1) throw new Error("Speech still exceeds the available window after tempo adjustment.");
          }
        }
        results.set(index, audio);
        caption.endMs = Math.max(caption.endMs, caption.startMs + Math.ceil(audio.length / 2 / (RATE / 1_000)));
      } catch (error) {
        signal.throwIfAborted();
        failed.add(index);
        failures.push(`${label}: ${error instanceof Error ? error.message : "speech generation failed"}`);
        onLog(failures.at(-1)!);
      }
    }
    if (failures.length && failures.length === changed.size) throw new Error(failures.join("\n"));
    if (failures.length) {
      // Partial updates are safe only when the old and requested narration windows align.
      if (!reuse || baseline!.length !== project.captions.length ||
        baseline!.some(([start, end], index) =>
          start !== project.captions[index].startMs || end !== project.captions[index].endMs)) {
        throw new Error(`No voice-over changes were published because the existing narration could not be safely preserved.\n${failures.join("\n")}`);
      }
    } else if (reuse) {
      for (const cue of baseline!) {
        if (!project.captions.some((caption) => same(cue, caption))) {
          timeline.fill(0, bytes(cue[0]), bytes(cue[1]));
        }
      }
    }
    for (const [index, audio] of results) {
      timeline.fill(0, bytes(captions[index].startMs), bytes(windowEnd(index)));
      audio.copy(timeline, bytes(captions[index].startMs));
    }
    const next: EditorProject = {
      ...project, captions, audioStartMs: demo.start, audioTrimMs: demo.start, audioDurationMs: demo.end - demo.start,
    };
    // Record what the audio actually says, so captions whose speech failed stay flagged as out of date.
    const spoken = captions.map((caption, index) => failed.has(index)
      ? baseline![index] : [caption.startMs, caption.endMs, caption.text]);
    next.voiceSignature = JSON.stringify(spoken);
    const raw = join(scratch, "timeline.pcm");
    const draft = join(scratch, "voiceover.wav");
    await writeFile(raw, timeline, { signal });
    await ffmpeg(["-f", "s16le", "-ar", String(RATE), "-ac", "1", "-i", raw,
      "-c:a", "pcm_s16le", draft], signal);
    if ((await stat(draft)).size < timeline.length + 44) throw new Error("Voice-over WAV encoding produced incomplete audio.");
    signal.throwIfAborted();
    await rename(draft, destination);
    return failures.length ? { ...next, failures } : next;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function regenerateWithSpeech(
  project: EditorProject, output: string, onLog: (message: string) => void, signal: AbortSignal,
  generate: Generate,
): Promise<VoiceResult> {
  return regenerate(project, output, onLog, signal, generate);
}

export const regenerateVoiceover: Regenerate = async (project, output, onLog, signal) => {
  const client = new PollyClient({});
  try {
    return await regenerate(project, output, onLog, signal,
      (text, abort, scratch) => pollySpeech(client, text, abort, scratch));
  } finally {
    client.destroy();
  }
};
