// Step 4: speak each script line within its original slot, rewriting lines that do not fit.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { PollyClient, SynthesizeSpeechCommand } from "@aws-sdk/client-polly";
import { rewriteLine } from "../step-3-rewrite-script/rewrite-script.ts";

// Polly reads text verbatim, so questions in the script are spoken, not answered.
const VOICE = "Tiffany";
const SAMPLE_RATE = 24_000;
const BYTES_PER_SAMPLE = 2;
const CONCURRENCY = 4;
// Speed changes inside this range are hard to hear.
const MIN_RATE = 0.9;
const MAX_RATE = 1.1;
const RETRIES = 2;
const run = promisify(execFile);

type Segment = { id: number; startMs: number; endMs: number; text: string; originalText: string };
type Synthesizer = (text: string) => Promise<Buffer>;
type Rewriter = typeof rewriteLine;
type Keys = { gateway: string };
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const isMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const samplesAt = (ms: number) => ms * SAMPLE_RATE / 1_000;

export function readScript(script: unknown) {
  if (!isRecord(script) || script.timeUnit !== "ms" || script.timeOrigin !== "recording" ||
    !isMs(script.durationMs) || script.durationMs === 0 || !Array.isArray(script.segments)) {
    throw new Error("Expected a Step 3 script on the recording clock");
  }
  const segments: Segment[] = [];
  const ids = new Set<number>();
  for (const item of script.segments as unknown[]) {
    if (!isRecord(item) || !isMs(item.id) || ids.has(item.id) || !isMs(item.startMs) || !isMs(item.endMs) ||
      item.endMs <= item.startMs || item.endMs > script.durationMs ||
      (segments.length > 0 && item.startMs < segments[segments.length - 1].endMs) ||
      typeof item.text !== "string" || !item.text.trim() || typeof item.originalText !== "string") {
      throw new Error("Invalid, duplicate, overlapping, or out-of-range Step 3 segment");
    }
    ids.add(item.id);
    segments.push({
      id: item.id, startMs: item.startMs, endMs: item.endMs, text: item.text.trim(), originalText: item.originalText,
    });
  }
  return { durationMs: script.durationMs, segments };
}

// Returns Ogg Vorbis; decode() converts it to mono PCM at SAMPLE_RATE.
export async function synthesize(text: string, client = new PollyClient({})) {
  const response = await client.send(new SynthesizeSpeechCommand({
    Engine: "generative", VoiceId: VOICE, OutputFormat: "ogg_vorbis",
    SampleRate: String(SAMPLE_RATE), TextType: "text", Text: text,
  }), { abortSignal: AbortSignal.timeout(120_000) });
  if (!response.AudioStream) throw new Error("Polly returned no audio");
  const audio = Buffer.from(await response.AudioStream.transformToByteArray());
  if (!audio.length) throw new Error("Polly returned empty audio");
  return audio;
}

// Generated clips can start and end with silence; trim both ends so only speech is fitted to the slot.
const TRIM_SILENCE = "silenceremove=start_periods=1:start_threshold=-50dB";

async function decode(speech: Buffer, path: string) {
  await writeFile(`${path}.audio`, speech);
  await run("ffmpeg", ["-v", "error", "-y", "-i", `${path}.audio`, "-map", "0:a:0",
    "-af", `${TRIM_SILENCE},areverse,${TRIM_SILENCE},areverse`,
    "-ar", String(SAMPLE_RATE), "-ac", "1", "-f", "s16le", `${path}.pcm`]);
  const samples = (await readFile(`${path}.pcm`)).length / BYTES_PER_SAMPLE;
  if (!samples) throw new Error("generated audio is empty");
  return samples;
}

// A line outside MIN_RATE..MAX_RATE is rewritten to fit and spoken again, up to RETRIES times.
// The last take is used: sped up to fill the slot, or slowed at most to MIN_RATE with silence after it.
async function fitSegment(segment: Segment, keys: Keys, generate: Synthesizer, rewrite: Rewriter, scratch: string) {
  const slotMs = segment.endMs - segment.startMs;
  const target = samplesAt(slotMs);
  let text = segment.text;
  let path = "";
  let rate = 0;
  for (let attempt = 0; ; attempt++) {
    path = join(scratch, `${segment.id}-${attempt}`);
    rate = await decode(await generate(text), path) / target;
    if ((rate >= MIN_RATE && rate <= MAX_RATE) || attempt === RETRIES) break;
    text = await rewrite({ originalText: segment.originalText, text, slotMs, spokenMs: Math.round(slotMs * rate) },
      keys.gateway);
  }
  const { stdout } = await run("ffmpeg", ["-v", "error", "-f", "s16le", "-ar", String(SAMPLE_RATE), "-ac", "1",
    "-i", `${path}.pcm`, "-af", `atempo=${Math.max(rate, MIN_RATE)},apad=whole_len=${target},atrim=end_sample=${target}`,
    "-f", "s16le", "pipe:1"], { encoding: "buffer", maxBuffer: target * BYTES_PER_SAMPLE + 1_024 });
  if (stdout.length !== target * BYTES_PER_SAMPLE) throw new Error("could not fit audio");
  return { audio: stdout, rate, text };
}

export async function generateVoiceover(
  recording: string, keys: Keys, generate: Synthesizer = synthesize, rewrite: Rewriter = rewriteLine,
) {
  const scriptPath = join(recording, "step-3-rewrite-script", "script.json");
  const script = JSON.parse(await readFile(scriptPath, "utf8"));
  const { durationMs, segments } = readScript(script);
  if (segments.length && !keys.gateway) throw new Error("Set OPENAI_API_KEY in processing/.env");
  const outputDir = join(recording, "step-4-generate-voiceover");
  await mkdir(outputDir, { recursive: true });
  const scratch = await mkdtemp(join(outputDir, ".voiceover-"));
  try {
    // Silence everywhere except the spoken slots keeps the track exactly as long as the video.
    const track = Buffer.alloc(samplesAt(durationMs) * BYTES_PER_SAMPLE);
    const rates = new Map<number, number>();
    const texts = new Map<number, string>();
    let next = 0;
    let failed = false;
    // Stop handing out work after the first failure and let in-flight lines finish before cleanup.
    const results = await Promise.allSettled(Array.from({ length: CONCURRENCY }, async () => {
      while (!failed && next < segments.length) {
        const segment = segments[next++];
        try {
          const { audio, rate, text } = await fitSegment(segment, keys, generate, rewrite, scratch).catch((error: Error) => {
            throw new Error(`Segment ${segment.id}: ${error.message}`);
          });
          audio.copy(track, samplesAt(segment.startMs) * BYTES_PER_SAMPLE);
          rates.set(segment.id, rate);
          texts.set(segment.id, text);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    }));
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
    const pcm = join(scratch, "voiceover.pcm");
    const draft = join(scratch, "voiceover.wav");
    await writeFile(pcm, track);
    await run("ffmpeg", ["-v", "error", "-y", "-f", "s16le", "-ar", String(SAMPLE_RATE), "-ac", "1",
      "-i", pcm, "-c:a", "pcm_s16le", draft]);
    // Lines still too long after rewrites are audibly sped up; list them for review.
    const speedWarnings = segments.filter(({ id }) => rates.get(id)! > MAX_RATE)
      .map(({ id, startMs, endMs }) => ({
        segmentId: id, startMs, endMs, text: texts.get(id)!, slotMs: endMs - startMs,
        generatedMs: Math.round((endMs - startMs) * rates.get(id)!), rate: Number(rates.get(id)!.toFixed(2)),
      }));
    const warningsDraft = join(scratch, "speed-warnings.json");
    await writeFile(warningsDraft, `${JSON.stringify({ maxRate: MAX_RATE, segments: speedWarnings }, null, 2)}\n`);
    // The script keeps the words actually spoken. It is saved first, so if the voice-over cannot be
    // saved, a rerun speaks the saved lines.
    const rewritten = segments.filter(({ id, text }) => texts.get(id) !== text).length;
    if (rewritten) {
      for (const item of script.segments) item.text = texts.get(item.id);
      const scriptDraft = join(scratch, "script.json");
      await writeFile(scriptDraft, `${JSON.stringify(script, null, 2)}\n`);
      await rename(scriptDraft, scriptPath);
    }
    const output = join(outputDir, "voiceover.wav");
    const warnings = join(outputDir, "speed-warnings.json");
    await rename(draft, output);
    if (speedWarnings.length) await rename(warningsDraft, warnings);
    else await rm(warnings, { force: true });
    return { output, rates, rewritten, speedWarnings, warnings };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function main() {
  const usage = "Usage: npm --prefix processing run step-4-generate-voiceover -- <recording-folder>";
  const [folder, ...extra] = process.argv.slice(2);
  if (folder === "--help" && !extra.length) {
    console.log(usage);
    return;
  }
  if (!folder || folder.startsWith("-") || extra.length) throw new Error(usage);
  const recording = resolve(process.env.INIT_CWD ?? process.cwd(), folder);
  const { output, rates, rewritten, speedWarnings, warnings } = await generateVoiceover(recording, {
    gateway: process.env.OPENAI_API_KEY?.trim() ?? "",
  });
  console.log(`Wrote ${output} (${rates.size} segments)`);
  if (rewritten) console.log(`Rewrote ${rewritten} lines to fit their slots in step-3-rewrite-script/script.json`);
  if (speedWarnings.length) {
    console.warn(`${speedWarnings.length} segments were sped up beyond ${MAX_RATE}x; see ${warnings}`);
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`Voice-over generation failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
