# Demo Arc: detailed reference

Record a Chrome tab with microphone narration and pointer events, then generate
a timestamped transcript, recommended zoom points, and AI voice-over.

## Record

1. In `chrome://extensions`, enable **Developer mode** and load `extension/` with **Load unpacked**.
2. Click **Start recording** in the Demo Arc popup. On first use, allow microphone access, then reopen the popup and start again.
3. Click **Stop recording**, save the ZIP, and extract it under `output/`. To discard a recording instead, click **Discard recording** while recording or after canceling the save dialog.

The ZIP contains `recording.webm` (tab video plus microphone) and `pointer-events.json`.
Video is recorded as H.264 at about 16 Mbps
so text stays sharp when zoomed; expect roughly 120 MB per minute.

Recording starts only after the tab has delivered its initial pointer viewport.
If pointer setup fails, refresh the web page and retry; video-only capture is not
silently accepted. Pointer timestamps are aligned to the recording clock at Start.
Pointer and target positions are mapped to the visible page area inside the video,
excluding letterbox bars. Switching tabs hides the tracked cursor until it moves
again. Keyboard-activated controls use their target bounds without inventing a
cursor position. Navigating/reloading the recorded page ends pointer tracking;
keep a recording within one document (SPA navigation is fine). Cross-origin iframe
interactions are not tracked yet. A partial log is marked `incomplete` with diagnostic
`errors` in `pointer-events.json`. Step 2 rejects logs without a viewport instead
of silently producing zero zooms.

## Process

Use Node.js 22.19+ and FFmpeg (`ffmpeg` and `ffprobe`). Copy [`processing/.env.example`](../processing/.env.example)
to `processing/.env` and set `ASSEMBLYAI_API_KEY`.
Steps 2, 3 and 4 also need `OPENAI_API_KEY` (OpenAI API).
Step 4 uses Amazon Polly: set `AWS_REGION` and provide AWS credentials (profile, SSO, or
environment variables) with `polly:SynthesizeSpeech` permission. No separate Polly key is needed.

From the repo root, replace the example path with your extracted recording folder:

```sh
npm --prefix processing ci
recording="output/demo-arc-YYYY-MM-DDTHH-MM-SS-SSSZ"
npm --prefix processing run step-0-extract-audio -- "$recording"
npm --prefix processing run step-1-transcribe -- "$recording"
npm --prefix processing run step-2-classify-zoom -- "$recording"
npm --prefix processing run step-3-rewrite-script -- "$recording"
npm --prefix processing run step-4-generate-voiceover -- "$recording"
```

| Step | Output inside the recording folder |
| --- | --- |
| 0. Extract the narration on the video clock | `step-0-extract-audio/narration.wav` |
| 1. Transcribe narration with AssemblyAI | `step-1-transcribe/transcript.json` |
| 2. Group pointer actions, then let OpenAI approve zooms from the transcript | `step-2-classify-zoom/zoom-points.json` |
| 3. Rewrite the narration as a compelling demo script with OpenAI | `step-3-rewrite-script/script.json` |
| 4. Generate a timed voice-over with Amazon Polly | `step-4-generate-voiceover/voiceover.wav` |

### How Step 2 picks zooms

1. **Same clock.** Pointer events, the transcript, and zooms are all in
   milliseconds from the start of the recording (see Step 0 below).
2. **Fixed rules group actions.** Clicks, typing, text selections, and narrated
   hovers become action groups; scrolling splits groups. Code sets the zoom start,
   end, level, and cursor-following path.
3. **The LLM makes the final call.** `gpt-6.2-sol` uses the **full
   transcript** to choose zoom or skip for each group. Its strict JSON schema
   returns only `{ groupId, zoom }` per group. Code merges consecutive approved groups.
4. **Decisions are cached.** Reruns reuse
   `step-2-classify-zoom/llm-decisions.json` while inputs are unchanged. Delete
   it to request a new decision.

Step 5 animates the zoom with a spring camera that follows the cursor.

### Step 0: one clock for every step

The extension records the tab video and microphone into one file, `recording.webm`,
so audio and video share the file's clock. Pointer events are aligned to the same clock
inside the extension. Step 0 extracts the microphone into
`step-0-extract-audio/narration.wav` (48 kHz mono, lossless WAV), keeping the audio's
own start time and padding or trimming it to exactly the video length. Step 1
transcribes this file and records its measured length as `durationMs`, which later
steps use as the video length, so the transcript, pointer events, zooms and final
voice-over all count time from video time 0.

Step 4 speaks every line of `script.json` with Polly's Generative Tiffany voice inside its original slot, on a silent track exactly
as long as the video. It does not change the video. A line that would need more than 1.1x or
less than 0.9x speed is rewritten to fit its slot and spoken again, up to twice; the final
words are saved back into `step-3-rewrite-script/script.json`, so the script always matches
the voice-over. The last take is then fitted: a short line is slowed to at most 0.9x and
followed by silence; a long line is sped up to fit.
Lines sped up beyond 1.1x are listed in `step-4-generate-voiceover/speed-warnings.json`
(only written when there are any); listen to those, and review the voice-over and zoom
timing before export.
Processing can incur API charges. Only use recordings approved for external processing.

## Story generation

[`processing/story/contract.ts`](../processing/story/contract.ts) defines the proposed
story inputs and version 1 `story.json` shape. The offline example lives in
`processing/story/contract.test.ts`.

Inputs pair Step 1's transcript and Step 3's polished script from the **same recording**,
with unchanged segment IDs and recording-relative millisecond slots. An optional
briefing supplies product, audience, goal, problem, or character details missing from
the recording. Output keeps that recording ID, story context, **one shared character**,
and intro/outro scene lists with narration, short editable overlay text, and separate
illustration descriptions. There are no middle-story slides or renderer/provider fields.

Supplied text cites transcript/script segments (including original recording-relative
times) or briefing fields; invented character framing is explicitly `fictional`.
Missing context stays `null` with an unresolved question, rather than being invented.
Do not introduce unsupported metrics, prices, product claims, or outcomes. A transcript
describing an action is not proof of its result; source links and TypeScript types do
not verify factual grounding. Review narration and factual overlays against the sources.
Visual descriptions are illustration direction, not factual overlay copy.

All scenes reuse the character's appearance and setting: person and goal, obstacle
and consequence, the existing demonstrated solution, then only a supported outcome.
A fictional emotional change must remain labeled as framing, not a product result.
An optional character reference is a **local** image path/identifier only; no image is
read/uploaded, and consistency cues cannot guarantee generated-image identity.
Scene audio durations will be measured later, not inferred from text. Source timestamps
are evidence locations, not scene durations or final timeline positions. No existing
processing or demo-only editor behavior changes in this step.

**Input preparation (Step 2):** `loadStoryInput(recordingFolder, { briefingPath? })`
in `processing/story/prepare-input.ts` reads the fixed Step 1/3 JSON paths inside
that folder and returns `{ input, warnings }`. A briefing is omitted unless a JSON
path is explicitly supplied; that path is resolved from the caller's working
directory. A supplied-but-missing or malformed briefing is an error. Briefing fields
are optional nonempty strings with the names above (`userGoal` for goal); unknown
fields are rejected. No missing context is filled in.

Preparation checks recording-relative units/origins, model names, safe
integer timing, nonempty ordered/non-overlapping segments within duration, unique
positive IDs, nested words and zoom-ID arrays. Transcript and script must agree on
duration, segment order/count/IDs, slots and exact original text. IDs need not be
consecutive. Text and source slots are preserved, not trimmed or retimed.
Missing, unreadable, invalid JSON or incompatible inputs fail explicitly.

**Provenance limitation:** these source artifacts contain no shared recording ID or
source hash; the recorder's saved files provide no cross-artifact identity link.
Loading from one folder and checking matching text/timing cannot detect every stale
or copied pair. The returned `recordingId` is only the folder name, and `warnings`
explicitly flags unverified identity for the caller to surface. Confirm the inputs'
origin before later generation. Preparation is read-only: it does not inspect images,
read credentials, contact providers, create `story.json`, or change existing artifacts.

**Story generation (Step 3):** `generateStory(prepared.input, apiKey)` in
`processing/story/generate-story.ts` makes one OpenAI API request using
`gpt-6.2-sol`, strict structured JSON, `store: false`, a 60-second timeout
and an 8,000-token completion limit. The key must be passed explicitly; this library
does not read `.env`. Calling it sends the supplied text to the gateway and can incur
charges. Only use approved inputs. Tests inject mocked network responses, not live calls.

The prompt treats transcript/briefing content as untrusted data and asks for connected,
concise intro/outro scenes with one shared character, separated overlays and illustration
directions, sourced claims and explicitly fictional framing. Generation revalidates input,
then checks every output field, unique scene IDs, nonempty narration, source references
and exact original segment slots. Null context requires an unresolved question; any
fictional character detail also requires a persona-confirmation question. Fictional
character details allow a draft without inventing purported personal facts.
Model-generated local reference-image paths and extra fields are rejected; the optional
local reference remains reserved for later locally supplied assets, never image uploads.

The result is `{ story, warnings }`, including the input identity warning, a mandatory
human-review warning, and a reminder when questions remain unresolved. HTTP failures,
refusals, truncation, invalid JSON and incompatible story output fail explicitly.
Structure and existing references **do not verify semantic support**: reviewers must
check claims, outcomes, fictional framing and character/visual continuity against sources.
The generation library has no file-writing, image/audio or editor responsibilities.

**Generate and save (Step 4):** after processing the recording through transcript and
script generation, run this independent command (it does not alter the demo timeline):

```sh
npm --prefix processing run generate-story -- "$recording"
# Optional briefing JSON; both paths are relative to the shell invoking npm:
npm --prefix processing run generate-story -- "$recording" --briefing "briefing.json"
```

These are alternatives, not successive steps. The command uses `OPENAI_API_KEY` from
the environment or `processing/.env` . Use
`npm --prefix processing run generate-story -- --help` for usage.
Required inputs are `<recording>/step-1-transcribe/transcript.json` and
`<recording>/step-3-rewrite-script/script.json`; a briefing is a JSON object such as
`{ "audience": "Designers", "userGoal": "Revise a heading" }`, using only facts supplied
for this recording. Omit unknown fields rather than inventing them.
It prints provenance/review warnings once and writes **`story/story.json` inside the
recording folder** only after successful generation and runtime validation. Review
its content and unresolved questions before using it; a saved draft is not verified truth.

An existing `story.json` is refused before requesting generation, including symlinks
or directories at that path. There is no overwrite flag: preserve or rename reviewed
stories yourself before explicitly generating another. Publication uses a same-filesystem
hard link from a fully written temporary file, atomically refusing any concurrently
created output instead of replacing it. Temporary files are cleaned up on ordinary
success/failure; original input artifacts are unchanged. Concurrent requests may both
incur charges, but only one can publish. Filesystems without hard-link support fail
explicitly rather than falling back to an unsafe overwrite. The story is not yet used
by the editor; this command creates no images, audio or animation.

**Standalone intro and outro assets**

1. `loadSavedStory(recording)` in `processing/story/load-saved-story.ts` reads only
   `<recording>/story/story.json` and validates the v1 structure and recording folder
   name. It preserves opaque scene IDs, narration order, editable overlays, text labels,
   source references and `unresolvedContext` for review. It does not recheck sources
   against the original artifacts, open image references, or treat questions as evidence.
2. Run `npm --prefix processing run generate-story-stills -- "$recording"` to write one
   deterministic 16:9 SVG per scene under `story/stills/`; local SVG generation is the
   default and needs no key or uploaded asset. To opt in to Firefly text-to-image,
   set `FIREFLY_CLIENT_ID` and an approved, unexpired `BEARER_TOKEN` in `processing/.env`,
   then run `npm --prefix processing run generate-story-stills -- "$recording" --renderer firefly`.
   Firefly receives each scene's visual description and, when marked fictional, the
   character appearance; it does not receive narration text. Later scenes upload the first
   generated still as a style reference for a more consistent character and
   setting (closer, not guaranteed identical). To keep approved intro images and regenerate
   only the outro, rename the stills folder and pass it with `--keep-intro-from <old-stills>`;
   kept images must still match that folder's saved hashes. Review those descriptions
   before choosing the external renderer. The stills are text-free; editable overlays and
   provenance stay in `story.json`. `scene-index.json` maps scene IDs to filenames and
   records the renderer. The command refuses to overwrite an existing stills folder;
   generated Firefly stills are not reproduced by later runs.
3. With ImageMagick (`magick`), FFmpeg (`ffmpeg` and `ffprobe`), and the same AWS credentials
   and `AWS_REGION` as Step 4, run `npm --prefix processing run generate-story-clips -- "$recording"`
   after generating stills. Only run it with narration approved for Amazon Polly processing.
   It sends each scene's narration to Amazon Polly (Generative Tiffany) and uses the decoded
   WAV duration for a gentle local zoom; video rounds up to whole frames without cutting audio.
   `story/clips/` holds a WAV and a narrated MP4 per scene, using the stills' filename
   stems. Overlays are not burned in. If scene order or illustrations change, regenerate
   stills first. Existing clips are not overwritten; recording narration and the editor
   are unchanged. Source-reference timestamps are not scene timing.
4. Run `npm --prefix processing run package-story-scenes -- "$recording"` to verify the
   generated assets and write the v1 `story/scene-manifest.json`. It lists scenes in playback
   order (intro, then outro), their original IDs, asset paths relative to the manifest,
   and measured narration and clip durations in milliseconds. Follow its `storyboard`
   path and join by scene ID for editable overlays, provenance, and open review questions.
   The manifest stores SHA-256 fingerprints of each scene's spoken text, still, WAV,
   and MP4. Run `npm --prefix processing run package-story-scenes -- "$recording" --verify`
   to check an existing manifest without modifying it, re-encoding assets, or calling
   providers. Overlay-only edits remain valid. Regenerate older clips that lack
   `clip-index.json`; rename an existing manifest before repackaging. Clip durations
   include whole-frame rounding.

Resolve relevant open questions and confirm the proposed persona before producing assets.
A missing outcome must never become an invented success.

**Offline verification:** `npm --prefix processing test` exercises all processing
tests, including mocked story generation, temporary-file publication, concurrent-output
protection and CLI help. `npm --prefix processing run typecheck` checks the TypeScript
contract. These checks do not read `.env` or call live providers. A real gateway smoke
test is a separate, deliberate paid/external-processing check; schema acceptance and
story quality against an actual recording are not established by the offline suite.

### Adding the story scenes to the editor

1. **Verify the handoff.** Run
   `npm --prefix processing run step-5-prepare-editor -- "$recording" --verify-story`.
   This read-only check uses verified scene order, local asset paths and measured durations,
   and joins each scene to its editable overlay and provenance by ID. Missing or stale
   assets fail; open review questions are reported. No editor project is created.
2. **Place the scenes.** Run
   `npm --prefix processing run step-5-prepare-editor -- "$recording" --with-story`.
   This creates a separate `step-5-story-editor/` project with the intro, demo, and outro in
   order. It shifts the demo's zooms, pointer playback, captions, and replacement audio
   together, including any `--audio-offset-ms` correction. Overlay text remains separate
   from media. Without `--with-story`,
   preparation still creates the unchanged demo-only `step-5-editor/` project.
3. **Preview and edit.** Run
   `npm --prefix processing run editor -- "$recording/step-5-story-editor"`.
   Choose **Edit video → Story overlays** and find the Intro or Outro overlay by its
   timeline timestamp. Edit its text or clear it to hide it, then choose **Apply changes**.
   Overlay edits don't modify `story.json`, change timing, or regenerate narration.
4. **Export the combined video.** Choose **Export video** in the editor. Open the MP4
   shown by the editor and check both scene transitions, narration sync, and the reviewed
   overlays. The demo-only export still uses the separate `step-5-editor/` project.

## Final review and export

Step 5 opens the **DemoArc editor**, a local page for reviewing the recording and exporting
the final video. Rendering uses the [HyperFrames](https://hyperframes.heygen.com) engine
(Apache-2.0) in the background; the bundled Anime.js animations are MIT licensed. Preview
and rendering stay local and need no account, subscription, watermark, or API key.
Optional voice regeneration sends caption text to Amazon Polly and incurs AWS charges.
HyperFrames usage telemetry is disabled.

Prepare captions **from the final audio**, not the script, so captions match what the
voice actually says.
This optional command uses local Whisper and downloads its runtime/model on first use
(internet and disk space required; no audio upload):

```sh
npm --prefix processing run editor:captions -- "$recording/step-4-generate-voiceover/voiceover.wav"
```

This writes `step-4-generate-voiceover/voiceover.srt`. Review its wording and timing.
An existing final-audio SRT can instead be supplied with `--captions <path>`.
Caption pages use cue-level timing; word-by-word timing is not inferred from the old narration.

```sh
npm --prefix processing run step-5-prepare-editor -- "$recording"
npm --prefix processing run editor -- "$recording/step-5-editor"
```

Preparation reads the recording, Step 2 zooms, pointer events and final voice-over.
It creates a self-contained `step-5-editor/` project with a seek-friendly H.264
review asset, **without the original microphone track**. Source artifacts are unchanged.
Odd video dimensions are rounded up to even dimensions for H.264, without cropping.
An existing editor project is never overwritten: rename it before preparing another version.

Click **Edit video**, then select a caption or effect on the timeline. Drag clips/edges
or enter exact start/end times. Customize Zoom, Pan, Spotlight or Fade, cursor highlights,
and caption appearance/motion. Click **Apply changes** to save and rebuild the preview
once; **Discard** abandons the draft.

After caption text/timing edits, **Regenerate voice** rebuilds narration using Amazon Polly
(generative Tiffany). Set `AWS_REGION` to a supported region (for example `us-east-1`) and
configure your standard AWS credentials/profile with `polly:SynthesizeSpeech` permission.
Speech can use the following gap and up to 10% speed-up; an overlong line is flagged without
replacing the saved audio. Source recording and Step 4 output remain unchanged.

Play the entire recording with sound. The voice-over starts with the video because
Step 0 put it on the video clock. Preparation rejects a voice-over that runs more than 80 ms
past the video instead of silently cutting off speech.

**Save and export:** Apply saves `project.json` and the derived `.hyperframes/render-variables.json`.
Click **Export video** to render `step-5-editor/<recording name>.mp4` with the chosen zooms,
cursor overlay, captions and replacement audio. You can also export from the terminal
with the saved settings:

```sh
npm --prefix processing run editor:render -- "$recording/step-5-editor"
```

The first export may download a compatible Chrome browser. Keep the whole project folder,
including `.hyperframes/`, to retain your saved choices.
