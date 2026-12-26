// Chrome's service worker connects the popup to the hidden recorder.
// It asks Chrome for access to the active tab and hands the recorder a stream ID.

let starting = false;

// Start prepares the hidden page and runs the countdown before requesting capture.
async function handleCommand(type) {
  if (starting) return { state: "starting" };

  if (type === "start") {
    starting = true;
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) throw new Error("Open a browser tab to start recording.");

      if (!(await hasRecorder())) {
        await chrome.offscreen.createDocument({
          url: "recorder/recorder.html",
          reasons: ["USER_MEDIA"],
          justification: "Keep recording the tab and microphone while the popup is closed.",
        });
      }

      await showCountdown(tab.id);
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["recorder/pointer-tracker.js"],
      });

      // The stream ID expires quickly, so request it only after the recorder page is ready.
      const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
      return await chrome.runtime.sendMessage({ target: "recorder", type, streamId, tabId: tab.id });
    } finally {
      starting = false;
    }
  }

  // Wait for the active tab to remove the countdown before asking Chrome to capture it.
  async function showCountdown(tabId) {
    try {
      const [countdown] = await chrome.scripting.executeScript({
        target: { tabId },
        files: ["recorder/countdown.js"],
      });
      if (countdown?.result === true) return;
    } catch (error) {
      throw new Error("Could not show the countdown. Open a regular web page and try again.", { cause: error });
    }
    throw new Error("The countdown was interrupted. Try starting the recording again.");
  }

  if (!(await hasRecorder())) return { state: "ready" };
  if (type === "save") return saveRecording();

  const result = await chrome.runtime.sendMessage({ target: "recorder", type });
  if (type === "stop" && result.state === "stopped") return saveRecording();
  return result;
}

// Use Chrome's native chooser for the ZIP. The hidden recorder owns its blob URL.
async function saveRecording() {
  const result = await chrome.runtime.sendMessage({ target: "recorder", type: "prepare-save" });
  if (!result.url) return result;

  try {
    await chrome.downloads.download({ url: result.url, filename: result.filename, saveAs: true });
  } catch (error) {
    console.error(error);
    return chrome.runtime.sendMessage({
      target: "recorder", type: "save-finished", url: result.url, error: "Could not save the recording. Try again.",
    });
  }
  return chrome.runtime.sendMessage({ target: "recorder", type: "status" });
}

// Chrome may finish after the popup closes. Match the download to the recorder's blob URL.
chrome.downloads.onChanged.addListener(async ({ id, state }) => {
  if (state?.current !== "complete" && state?.current !== "interrupted") return;
  try {
    const [item] = await chrome.downloads.search({ id });
    if (item?.byExtensionId !== chrome.runtime.id || !(await hasRecorder())) return;

    const error = state.current === "complete" ? undefined
      : item.error === "USER_CANCELED" ? "Save canceled. Your recording is still available."
        : "Could not save the recording. Try again.";
    await chrome.runtime.sendMessage({ target: "recorder", type: "save-finished", url: item.url, error });
  } catch (error) {
    console.error(error);
  }
});

// Ask Chrome rather than keeping a flag that would be lost if the worker went idle.
async function hasRecorder() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  return contexts.length > 0;
}

// Reply to popup messages after the async command completes.
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.target === "pointer-control") {
    if (sender.url !== chrome.runtime.getURL("recorder/recorder.html")) return;
    // The hidden recorder cannot use chrome.tabs directly.
    const { tabId, ...command } = message;
    chrome.tabs.sendMessage(tabId, { ...command, target: "pointer-tracker" }, { frameId: 0 })
      .then(respond, (error) => respond({ error: error.message }));
    return true;
  }
  if (message.target !== "background") return;

  handleCommand(message.type).then(respond, (error) => {
    console.error(error);
    respond({ error: error.message });
  });
  return true;
});
