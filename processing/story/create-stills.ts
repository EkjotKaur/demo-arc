import { lstat, mkdir, open, readFile, rmdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createHash } from "node:crypto";
import { type FireflyImage, generateFireflyImage } from "./firefly-image.ts";
import { illustrateCharacter, illustrateScene } from "./illustrate-locally.ts";
import { loadSavedStory } from "./load-saved-story.ts";
import { readJson } from "./prepare-input.ts";
import { planStoryStills, type StillRenderer } from "./still-index.ts";
import { isRecord } from "./validate-story.ts";

const USAGE = "Usage: npm --prefix processing run generate-story-stills -- <recording-folder> " +
  "[--renderer local|firefly] [--keep-intro-from <previous-firefly-stills-folder>]";
const sha256 = (contents: Buffer) => createHash("sha256").update(contents).digest("hex");

// Reuse approved intro images only when the earlier Firefly index still matches them byte-for-byte.
async function readKeptIntroStills(
  directory: string, intros: { scene: { id: string }; stem: string }[],
): Promise<Map<string, FireflyImage>> {
  if (!(await lstat(directory)).isDirectory()) throw new Error(`Expected a real stills directory: ${directory}`);
  const indexPath = join(directory, "scene-index.json");
  if (!(await lstat(indexPath)).isFile()) throw new Error(`Expected a regular story still index: ${indexPath}`);
  const index = await readJson(indexPath, "kept story still index");
  if (!isRecord(index) || index.renderer !== "firefly" || !Array.isArray(index.scenes)) {
    throw new Error("--keep-intro-from must point to a Firefly stills folder");
  }
  const kept = new Map<string, FireflyImage>();
  for (const { scene, stem } of intros) {
    const saved = index.scenes.find((entry) => isRecord(entry) && entry.phase === "intro" && entry.sceneId === scene.id);
    const match = isRecord(saved) && typeof saved.file === "string" ?
      new RegExp(`^${stem}\\.(jpg|png|webp)$`).exec(saved.file) : null;
    if (!isRecord(saved) || !match || typeof saved.sha256 !== "string") {
      throw new Error(`Kept stills do not contain intro scene ${JSON.stringify(scene.id)}`);
    }
    const path = join(directory, match[0]);
    if (!(await lstat(path)).isFile()) throw new Error(`Expected a regular story still: ${path}`);
    const bytes = await readFile(path);
    if (sha256(bytes) !== saved.sha256) throw new Error(`Kept intro still does not match its saved hash: ${path}`);
    kept.set(scene.id, { bytes, extension: match[1] as FireflyImage["extension"] });
  }
  return kept;
}

export async function createStoryStills(
  recording: string,
  options: {
    renderer?: StillRenderer;
    clientId?: string;
    bearerToken?: string;
    request?: typeof fetch;
    keepIntroFrom?: string;
  } = {},
) {
  const renderer = options.renderer ?? "local";
  if (options.keepIntroFrom && renderer !== "firefly") {
    throw new Error("--keep-intro-from can only be used with --renderer firefly");
  }
  const clientId = options.clientId?.trim() ?? "";
  const bearerToken = options.bearerToken?.trim() ?? "";
  if (renderer === "firefly" && (!clientId || !bearerToken)) {
    throw new Error("Firefly rendering requires FIREFLY_CLIENT_ID and BEARER_TOKEN");
  }
  const story = await loadSavedStory(recording);
  const storyDir = join(resolve(recording), "story");
  if (!(await lstat(storyDir)).isDirectory()) {
    throw new Error(`Cannot write story stills: ${storyDir} must be a directory, not a symlink.`);
  }
  const output = join(storyDir, "stills");
  try {
    await mkdir(output);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new Error(`Story stills already exist: ${output}. Keep them or rename the folder before generating again.`, { cause: error });
    }
    throw error;
  }

  const written: string[] = [];
  async function writeAsset(file: string, contents: string | Buffer) {
    const path = join(output, file);
    const handle = await open(path, "wx");
    written.push(path);
    try {
      await handle.writeFile(contents);
    } finally {
      await handle.close();
    }
  }

  try {
    const { entries, index } = planStoryStills(story, renderer);
    const indexedScenes = [];
    if (renderer === "local") {
      const reference = illustrateCharacter(story.character);
      if (!index.characterReference) throw new Error("Local renderer is missing its character reference path");
      await writeAsset(index.characterReference, reference);
      for (const { phase, scene, file } of entries) {
        await writeAsset(file, illustrateScene(reference, scene, phase));
      }
    } else {
      let reference: FireflyImage | undefined;
      const kept = options.keepIntroFrom ?
        await readKeptIntroStills(resolve(options.keepIntroFrom), entries.filter(({ phase }) => phase === "intro")) :
        new Map<string, FireflyImage>();
      for (const { phase, scene, file } of entries) {
        const keptImage = kept.get(scene.id);
        if (keptImage) {
          reference ??= keptImage;
          const actualFile = `${file.slice(0, file.lastIndexOf("."))}.${keptImage.extension}`;
          await writeAsset(actualFile, keptImage.bytes);
          indexedScenes.push({ phase, sceneId: scene.id, file: actualFile, sha256: sha256(keptImage.bytes) });
          continue;
        }
        const promptParts = [`Exaggerated cartoon expression: ${scene.visualDescription}`];
        if (story.character.appearance.kind === "fictional") {
          promptParts.push(`Character: ${story.character.appearance.text}`);
        }
        if (reference) {
          promptParts.push("Match the reference's character design and art style only, not its pose, mood or background");
        }
        promptParts.push("Flat 2D cartoon illustration, clean outlines, warm palette, no text, wide 16:9 scene");
        const prompt = promptParts.map((part) => part.trim().replace(/[.!?]+$/, "")).join(". ");
        const image = await generateFireflyImage(
          prompt,
          {
            clientId, bearerToken, request: options.request, reference,
          },
        );
        reference ??= image;
        const actualFile = `${file.slice(0, file.lastIndexOf("."))}.${image.extension}`;
        await writeAsset(actualFile, image.bytes);
        indexedScenes.push({ phase, sceneId: scene.id, file: actualFile, sha256: sha256(image.bytes) });
      }
    }
    const savedIndex = renderer === "firefly" ?
      { ...index, scenes: indexedScenes } : index;
    await writeAsset("scene-index.json", `${JSON.stringify(savedIndex, null, 2)}\n`);
    return { output, story, ...savedIndex };
  } catch (error) {
    try {
      for (const path of written) await unlink(path);
      await rmdir(output);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `Cannot generate or clean up story stills in ${output}`);
    }
    throw error;
  }
}

export async function runStoryStillsCommand(args: string[], cwd: string) {
  const { positionals, values } = parseArgs({
    args, allowPositionals: true,
    options: {
      help: { type: "boolean" }, renderer: { type: "string" }, "keep-intro-from": { type: "string" },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (positionals.length !== 1 || !positionals[0].trim()) throw new Error(USAGE);
  const renderer = values.renderer ?? "local";
  if (renderer !== "local" && renderer !== "firefly") throw new Error(USAGE);
  const result = await createStoryStills(resolve(cwd, positionals[0]), {
    renderer,
    clientId: process.env.FIREFLY_CLIENT_ID,
    bearerToken: process.env.BEARER_TOKEN,
    keepIntroFrom: values["keep-intro-from"] && resolve(cwd, values["keep-intro-from"]),
  });
  if (result.story.unresolvedContext.length) {
    console.warn("Warning: The storyboard has open context or persona questions. Review them before production.");
  }
  console.log(`Wrote ${result.scenes.length} scene stills to ${result.output} (${renderer})`);
}

if (import.meta.main) {
  runStoryStillsCommand(process.argv.slice(2), process.env.INIT_CWD ?? process.cwd()).catch((error: unknown) => {
    console.error(`Story still generation failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
