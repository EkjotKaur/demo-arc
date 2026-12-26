// Step 1: save AssemblyAI's sentence and word timings for the Step 0 narration, on the recording clock.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { AssemblyAI } from "assemblyai";

const MODEL = "assemblyai-stt-3-7";
type Sentences = Awaited<ReturnType<AssemblyAI["transcripts"]["sentences"]>>;

// Keep the provider's sentence boundaries and word timings unchanged.
export function formatTranscript(durationMs: number, { sentences }: Pick<Sentences, "sentences">) {
  return {
    timeUnit: "ms",
    timeOrigin: "recording",
    durationMs,
    model: MODEL,
    segments: sentences.map(({ text, start, end, words }, index) => ({
      id: index + 1,
      text,
      startMs: start,
      endMs: end,
      words: words.map(({ text, start, end }) => ({ text, startMs: start, endMs: end })),
    })),
  };
}

// AssemblyAI rounds audio_duration to whole seconds. Step 0 sized the WAV to the video, so measure it.
async function wavDurationMs(file: string) {
  const { stdout } = await promisify(execFile)("ffprobe", [
    "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file,
  ], { timeout: 30_000 });
  const seconds = Number.parseFloat(stdout);
  if (!(seconds > 0)) throw new Error(`Could not read the narration duration: ${file}`);
  return Math.round(seconds * 1_000);
}

// Upload the aligned narration, then fetch the completed transcript as sentences.
async function main() {
  const usage = "Usage: npm --prefix processing run step-1-transcribe -- <recording-folder>";
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { help: { type: "boolean" } },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (positionals.length !== 1) throw new Error(usage);
  const apiKey = process.env.ASSEMBLYAI_API_KEY;
  if (!apiKey?.trim()) throw new Error("Set ASSEMBLYAI_API_KEY in processing/.env");

  // npm runs from processing/, but callers supply paths relative to their own shell.
  const recording = resolve(process.env.INIT_CWD ?? process.cwd(), positionals[0]);
  const input = join(recording, "step-0-extract-audio", "narration.wav");
  if (!(await stat(input).catch(() => undefined))?.isFile()) {
    throw new Error(`Missing ${input}. Run step-0-extract-audio first.`);
  }

  const client = new AssemblyAI({ apiKey });
  console.log(`Transcribing ${input}`);
  const job = await client.transcripts.transcribe({ audio: input, speech_models: [MODEL] });
  if (job.status !== "completed") {
    throw new Error(job.error ?? `Unexpected AssemblyAI job status: ${job.status}`);
  }
  const transcript = formatTranscript(await wavDurationMs(input), await client.transcripts.sentences(job.id));
  const outputDir = join(recording, "step-1-transcribe");
  await mkdir(outputDir, { recursive: true });
  const output = join(outputDir, "transcript.json");
  const scratch = await mkdtemp(join(outputDir, ".transcript-"));
  const draft = join(scratch, "transcript.json");
  try {
    // Replace the previous transcript only after the new JSON is fully written.
    await writeFile(draft, `${JSON.stringify(transcript, null, 2)}\n`);
    await rename(draft, output);
  } finally {
    await rm(draft, { force: true });
    await rmdir(scratch);
  }
  console.log(`Wrote ${output} (${transcript.segments.length} segments)`);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`Transcription failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
