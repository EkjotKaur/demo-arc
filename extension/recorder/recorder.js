// The hidden recorder owns the media streams so closing the popup doesn't end capture.
// It holds the finished recording in memory until Chrome saves it.

import { downloadZip } from "../vendor/client-zip.js";

// Chrome's default bitrate (~2.5 Mbps) blurs text once zoomed. H.264 is hardware-encoded on Mac.
// Processing reads the microphone from this one file, so audio and video share the container clock.
const MIME_TYPE = "video/webm;codecs=h264,opus";
const VIDEO_BITS_PER_SECOND = 16_000_000;
const AUDIO_BITS_PER_SECOND = 128_000;

let recording;
let lastRecording;
let recordingError;
let saving = false;
let discarding = false;
let archiveUrl;
let saved = false;

// Combine video from the selected tab with audio from the microphone, not the tab.
async function startRecording(streamId, tabId) {
  if (recording || saving || discarding) return;

  const tracks = [];
  let recorder;
  try {
    const tab = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId, maxFrameRate: 60 },
      },
    });
    tracks.push(...tab.getVideoTracks());

    const microphone = await getMicrophone();
    tracks.push(...microphone.getAudioTracks());

    if (tracks.some((track) => track.readyState !== "live")) {
      throw new Error("The tab or microphone disconnected. Try again.");
    }

    const videoSize = tracks[0].getSettings();
    if (!Number.isFinite(videoSize.width) || !Number.isFinite(videoSize.height) ||
      videoSize.width <= 0 || videoSize.height <= 0) {
      throw new Error("Could not read the tab video dimensions. Try recording again.");
    }

    recorder = new MediaRecorder(new MediaStream(tracks), {
      mimeType: MIME_TYPE, videoBitsPerSecond: VIDEO_BITS_PER_SECOND, audioBitsPerSecond: AUDIO_BITS_PER_SECOND,
    });
    const file = collectRecording(recorder);
    const startedAt = new Date();
    const pointer = {
      tabId, sessionId: crypto.randomUUID(), events: [], errors: [],
      video: { width: videoSize.width, height: videoSize.height },
    };

    // MediaRecorder's start event supplies the recording origin, after the countdown.
    const pointerReady = new Promise((resolve) => {
      recorder.addEventListener("start", () => {
        if (pointer.end === undefined) {
          pointer.start = performance.now();
          pointer.tracking = controlPointer(pointer, "start");
        }
        resolve(pointer.tracking);
      }, { once: true });
    });

    // End the session if the source tab closes or the microphone disconnects.
    for (const track of tracks) {
      track.addEventListener("ended", () => stopRecording(), { once: true });
    }
    recorder.start();
    const finished = file.then(async (video) => {
      for (const track of tracks) track.stop();
      await stopPointer(pointer);
      if (video) {
        const events = pointer.events
          .map(({ t, ...event }) => ({ ...event, t: t + pointer.clockOffset }))
          .filter(({ t }) => t >= pointer.start && t <= pointer.end)
          .sort((a, b) => a.t - b.t)
          .map(({ t, ...event }) => ({ ...event, t: t - pointer.start }));
        if (!events.some(({ type }) => type === "viewport")) {
          pointer.errors.push("No pointer viewport was captured on the recording timeline.");
        }
        if (events.some(({ type }) => type === "pagehide")) {
          pointer.errors.push("The recorded page navigated or closed; pointer capture ended.");
        }
        lastRecording = {
          video, startedAt,
          pointerEvents: {
            timeUnit: "ms", video: pointer.video, events,
            incomplete: pointer.errors.length > 0,
            ...(pointer.errors.length ? { errors: pointer.errors } : {}),
          },
        };
        if (pointer.errors.length) recordingError = `Pointer data is incomplete: ${pointer.errors.join(" ")}`;
      } else {
        recordingError = "Could not finish the recording. Try again.";
      }
      recording = undefined;
    });
    recording = { recorder, finished, pointer };
    lastRecording = undefined;
    recordingError = undefined;
    saved = false;
    if (await Promise.race([pointerReady, finished]) === false) {
      await stopRecording();
      lastRecording = undefined;
      throw new Error(`Could not start pointer capture. ${pointer.errors[0]} Refresh the tab and try again.`);
    }
  } catch (error) {
    // If setup fails partway through, release any inputs we already opened.
    stopRecorder(recorder);
    for (const track of tracks) track.stop();
    recordingError = error.message;
    throw error;
  }
}

// The worker relays commands to the tab; the recorder retains the event data.
async function controlPointer(pointer, type) {
  try {
    const sentAt = performance.now();
    const result = await chrome.runtime.sendMessage({
      target: "pointer-control", type, tabId: pointer.tabId, sessionId: pointer.sessionId,
      ...(type === "start" ? { video: pointer.video } : {}),
    });
    const receivedAt = performance.now();
    if (!result?.ok) throw new Error(result?.error || "The pointer tracker did not respond.");
    if (type === "start") {
      if (!Number.isFinite(result.startedAt) || !Number.isFinite(result.repliedAt)) {
        throw new Error("The pointer tracker did not return its clock.");
      }
      // The tab's own processing time is excluded, so the error is bounded by the message legs' asymmetry.
      pointer.clockOffset = (sentAt + receivedAt - result.startedAt - result.repliedAt) / 2;
      if (!pointer.events.some(({ type }) => type === "viewport")) {
        throw new Error("The pointer tracker did not deliver its initial viewport.");
      }
    }
    return true;
  } catch (error) {
    pointer.errors.push(`Could not ${type} pointer capture: ${error.message}`);
    console.warn(`Demo-arc could not ${type} pointer capture.`, error);
    return false;
  }
}

// Freeze the cutoff immediately, then wait for the tab's final buffered events.
function stopPointer(pointer) {
  if (pointer.end === undefined) {
    pointer.end = performance.now();
    pointer.flushed = pointer.tracking?.then(() => controlPointer(pointer, "stop"));
  }
  return pointer.flushed;
}

// Wait for a recorder's last data chunk and turn its output into one WebM.
function collectRecording(recorder) {
  const chunks = [];
  let failed = false;
  recorder.addEventListener("dataavailable", ({ data }) => {
    if (data.size > 0) chunks.push(data);
  });
  recorder.addEventListener("error", ({ error }) => {
    failed = true;
    console.error(error);
    stopRecording();
  });
  return new Promise((resolve) => {
    recorder.addEventListener("stop", () => {
      resolve(!failed && chunks.length ? new Blob(chunks, { type: recorder.mimeType }) : undefined);
    }, { once: true });
  });
}

// The hidden page can't ask for microphone permission; tell the user how to grant it.
async function getMicrophone() {
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (error) {
    if (error.name === "NotAllowedError") {
      throw new Error("Microphone access is blocked. Check your Chrome and system microphone permissions, then try again.", { cause: error });
    }
    if (error.name === "NotFoundError") {
      throw new Error("No microphone found. Connect a microphone and try again.", { cause: error });
    }
    throw error;
  }
}

// Stop the encoder if it is still running, including during a partial start.
function stopRecorder(recorder) {
  if (recorder && recorder.state !== "inactive") recorder.stop();
}

// Wait for the WebM before reporting that recording has stopped.
function stopRecording() {
  if (!recording) return;
  stopPointer(recording.pointer);
  stopRecorder(recording.recorder);
  return recording.finished;
}

// Stop an active capture before releasing its media, or discard a finished capture.
async function discardRecording() {
  if (saving || discarding) return;
  discarding = true;
  try {
    if (recording) await stopRecording();
    lastRecording = undefined;
    recordingError = undefined;
    saved = false;
  } finally {
    discarding = false;
  }
}

// Report the current state even if the popup was closed and reopened.
function getStatus() {
  if (discarding) return { state: "stopping" };
  if (recording) {
    return { state: recording.recorder.state !== "inactive" ? "recording" : "stopping" };
  }
  if (saving) return { state: "saving" };
  return { state: saved ? "saved" : lastRecording ? "stopped" : "ready", error: recordingError };
}

// Package already-encoded media without recompressing it or converting formats.
async function prepareSave() {
  if (!lastRecording || saving) return getStatus();
  const { video, startedAt, pointerEvents } = lastRecording;
  const folder = `demo-arc-${startedAt.toISOString().replace(/[:.]/g, "-")}`;
  saving = true;
  try {
    const archive = await downloadZip([
      { name: `${folder}/recording.webm`, input: video, lastModified: startedAt },
      { name: `${folder}/pointer-events.json`, input: JSON.stringify(pointerEvents), lastModified: startedAt },
    ]).blob();
    archiveUrl = URL.createObjectURL(archive);
    return { state: "saving", url: archiveUrl, filename: `${folder}.zip` };
  } catch (error) {
    saving = false;
    throw new Error("Could not prepare the recording for saving. Try again.", { cause: error });
  }
}

// Release the download URL, keeping the original files if the save didn't finish.
function finishSave(url, error) {
  if (!archiveUrl || url !== archiveUrl) return;
  URL.revokeObjectURL(archiveUrl);
  archiveUrl = undefined;
  saving = false;
  saved = !error;
  recordingError = error || (lastRecording?.pointerEvents.incomplete
    ? `Recording saved, but pointer data is incomplete: ${lastRecording.pointerEvents.errors.join(" ")}`
    : undefined);
  if (saved) lastRecording = undefined;
}

// Run a command from the service worker and return the current recorder state.
async function handleCommand({ type, streamId, url, error, tabId }) {
  if (type === "start") await startRecording(streamId, tabId);
  if (type === "stop") await stopRecording();
  if (type === "discard") await discardRecording();
  if (type === "prepare-save") return prepareSave();
  if (type === "save-finished") finishSave(url, error);
  return getStatus();
}

// Reply to commands routed here by the service worker.
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.target === "pointer-events") {
    const pointer = recording?.pointer;
    const accepted = Boolean(pointer && message.sessionId === pointer.sessionId &&
      sender.tab?.id === pointer.tabId && sender.frameId === 0);
    if (accepted) {
      for (const event of message.events) pointer.events.push(event);
    }
    respond({ accepted });
    return;
  }
  if (message.target !== "recorder") return;

  handleCommand(message).then(respond, (error) => {
    console.error(error);
    respond({ ...getStatus(), error: error.message });
  });
  return true;
});
