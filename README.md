# Demo Arc

Turn a rough, narrated screen recording into a clear demo video.

## The problem

Recording a workflow takes minutes. Making it easy to follow takes much longer:

- the video jumps into the product before saying what problem it solves
- small but important clicks get lost on a busy screen
- the narration has pauses, restarts and filler
- every change to the script means recording again

## What Demo Arc does

- **Zooms in on what matters**, using your clicks and narration
- **Cleans up the script** and speaks it with an AI voice, timed to the video
- **Adds intro and outro scenes** that frame the demo as a short story
- **Lets you edit** captions, effects and timing, regenerating voice only for changed lines

## How it works

```
Chrome extension  ->  tab video + microphone + pointer events
        |
   FFmpeg         ->  narration audio
   AssemblyAI     ->  timestamped transcript
   OpenAI         ->  zoom decisions and rewritten script
   Amazon Polly   ->  voice-over
        |
   Local editor   ->  preview, adjust, export MP4
```

All timestamps use one clock, counted from the start of the video, so zooms, captions and voice stay in sync.

## Quick start

You need Node.js 22.19 or newer, FFmpeg, API keys for [AssemblyAI](https://www.assemblyai.com) and [OpenAI](https://platform.openai.com), and AWS credentials that allow `polly:SynthesizeSpeech`. These services can charge you.

1. Load `extension/` in `chrome://extensions` (Developer mode, **Load unpacked**).
2. Record a tab, stop, and unzip the download into `output/`.
3. Process it:

```sh
cp processing/.env.example processing/.env   # add your keys
npm --prefix processing ci
recording="output/<your-recording-folder>"
for step in 0-extract-audio 1-transcribe 2-classify-zoom 3-rewrite-script 4-generate-voiceover 5-prepare-editor; do
  npm --prefix processing run "step-$step" -- "$recording" || break
done
npm --prefix processing run editor -- "$recording/step-5-editor"
```

Only process recordings you are allowed to send to these services.

## Tech stack

TypeScript, Node.js, Chrome Extension APIs, FFmpeg, AssemblyAI, OpenAI, Amazon Polly, HyperFrames. Adobe Firefly is an optional image renderer for the intro and outro.

## Development

```sh
npm --prefix processing test
npm --prefix processing run typecheck
```

## More detail

[docs/DETAILS.md](docs/DETAILS.md) covers recording limits, each processing step, story scenes, the editor and export.
