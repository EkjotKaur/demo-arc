// This script runs the toolbar popup and the one-time microphone permission tab.
// It doesn't own the recording, because Chrome destroys the popup when it closes.

const states = {
  ready: { status: "", label: "Start recording", command: "start" },
  starting: { status: "", label: "Starting..." },
  recording: { status: "Recording tab and microphone", label: "Stop recording", command: "stop" },
  stopping: { status: "", label: "Stopping..." },
  stopped: { status: "Recording ready to save", label: "Save recording", command: "save" },
  saving: { status: "", label: "Saving..." },
  saved: { status: "Recording saved", label: "Start recording", command: "start" },
};

const statusText = document.querySelector("#status");
const primary = document.querySelector("#primary");
const discard = document.querySelector("#discard");

let state = states.ready;

// Show the action and message that match the recorder's latest state.
function showState(name, error) {
  state = states[name];
  statusText.textContent = error || state.status;
  primary.textContent = state.label;
  primary.disabled = !state.command;
  discard.hidden = name !== "recording" && name !== "stopped";
  discard.disabled = false;

  // If the popup reopened mid-command, keep checking until that command finishes.
  if (name === "starting" || name === "stopping" || name === "saving") {
    setTimeout(() => sendCommand("status"), 250);
  }
}

// Send a command to the service worker and show its reply or a readable error.
async function sendCommand(type) {
  try {
    const { state: nextState, error } = await chrome.runtime.sendMessage({ target: "background", type });
    showState(nextState ?? "ready", error);
  } catch (error) {
    console.error(error);
    showState("ready", "Could not reach the recorder. Reopen Demo-arc and try again.");
  }
}

// Send the button's command. Start checks mic permission before contacting the recorder.
async function handlePrimaryClick() {
  const { command } = state;
  primary.disabled = true;
  discard.disabled = true;
  primary.textContent = command === "start" ? "Starting..." : command === "stop" ? "Stopping..." : "Saving...";

  if (command === "start") {
    try {
      const microphone = await navigator.permissions.query({ name: "microphone" });
      if (microphone.state === "prompt") {
        await chrome.tabs.create({ url: chrome.runtime.getURL("popup/popup.html?setup=mic") });
        showState("ready");
        return;
      }
      if (microphone.state === "denied") {
        showState("ready", "Microphone is blocked. Set Microphone to Allow in Demo-arc's Chrome site settings.");
        return;
      }
    } catch (error) {
      console.error(error);
      showState("ready", "Could not open microphone setup. Try again.");
      return;
    }
  }

  await sendCommand(command);
}

async function handleDiscardClick() {
  primary.disabled = true;
  discard.disabled = true;
  await sendCommand("discard");
}

// Ask Chrome from the visible setup tab. Release the test stream without recording it.
async function requestMicrophone() {
  const status = document.querySelector("#permission-status");
  const retry = document.querySelector("#allow-microphone");
  retry.hidden = true;
  status.textContent = "Choose Allow in Chrome's microphone prompt.";

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop();
  } catch (error) {
    console.error(error);
    status.textContent = error.name === "NotAllowedError"
      ? "Microphone access wasn't granted. Try again or check Demo-arc's Chrome site settings."
      : "Couldn't access your microphone. Check that it's connected and try again.";
    retry.hidden = false;
    return;
  }

  status.textContent = "Microphone enabled. Return to your tab and click Start recording in Demo-arc.";
  try {
    const tab = await chrome.tabs.getCurrent();
    if (tab?.id) await chrome.tabs.remove(tab.id);
  } catch (error) {
    // Access was granted; the message above explains how to continue if the tab stays open.
    console.warn(error);
  }
}

if (new URLSearchParams(location.search).get("setup") === "mic") {
  document.querySelector("#recording-view").hidden = true;
  document.querySelector("#permission-view").hidden = false;
  document.querySelector("#allow-microphone").addEventListener("click", requestMicrophone);
  requestMicrophone();
} else {
  primary.addEventListener("click", handlePrimaryClick);
  discard.addEventListener("click", handleDiscardClick);
  // Fetch the current state every time the popup opens.
  sendCommand("status");
}
