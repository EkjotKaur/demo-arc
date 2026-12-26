import { link, lstat, mkdir, mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { generateStory } from "./generate-story.ts";
import { loadStoryInput } from "./prepare-input.ts";

const USAGE = "Usage: npm --prefix processing run generate-story -- <recording-folder> [--briefing <path>]";

function existingStory(output: string) {
  return new Error(`Story already exists: ${output}. Keep it to preserve your edits, or rename it before generating again. Refusing to overwrite.`);
}

export async function createStory(
  recording: string,
  apiKey: string,
  options: { briefingPath?: string } = {},
  request: typeof fetch = fetch,
) {
  if (!recording.trim()) throw new Error("Expected a recording folder path");
  const folder = resolve(recording);
  const outputDir = join(folder, "story");
  const output = join(outputDir, "story.json");
  try {
    // lstat also protects dangling symlinks, not just readable regular files.
    await lstat(output);
    throw existingStory(output);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  const { input } = await loadStoryInput(folder, options);
  await mkdir(outputDir, { recursive: true });
  const scratch = await mkdtemp(join(outputDir, ".story-"));
  const draft = join(scratch, "story.json");
  try {
    const { story, warnings } = await generateStory(input, apiKey, request);
    await writeFile(draft, `${JSON.stringify(story, null, 2)}\n`, { flag: "wx" });
    try {
      // Unlike rename, link atomically publishes a complete file without replacing an existing entry.
      await link(draft, output);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") throw existingStory(output);
      throw error;
    }
    return { output, warnings };
  } finally {
    await rm(draft, { force: true });
    await rmdir(scratch);
  }
}

export async function runStoryCommand(
  args: string[],
  options: { cwd: string; apiKey?: string; request?: typeof fetch },
) {
  const { positionals, values } = parseArgs({
    args, allowPositionals: true,
    options: { help: { type: "boolean" }, briefing: { type: "string" } },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (positionals.length !== 1 || !positionals[0].trim() ||
    (values.briefing !== undefined && !values.briefing.trim())) {
    throw new Error(USAGE);
  }
  if (!options.apiKey?.trim()) throw new Error("Set OPENAI_API_KEY in processing/.env");
  const { output, warnings } = await createStory(
    resolve(options.cwd, positionals[0]),
    options.apiKey,
    values.briefing === undefined ? {} : { briefingPath: resolve(options.cwd, values.briefing) },
    options.request,
  );
  // Generation already includes preparation's identity warning; do not print it twice.
  for (const warning of warnings) console.warn(`Warning: ${warning}`);
  console.log(`Wrote ${output}`);
}

if (import.meta.main) {
  runStoryCommand(process.argv.slice(2), {
    cwd: process.env.INIT_CWD ?? process.cwd(),
    apiKey: process.env.OPENAI_API_KEY,
  }).catch((error: unknown) => {
    console.error(`Story generation failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
