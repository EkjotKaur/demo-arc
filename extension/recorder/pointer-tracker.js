// Runs in the recorded tab's main document. Collects geometry and timing, never page text.
(() => {
  if (globalThis.demoArcPointerTracker) return;
  globalThis.demoArcPointerTracker = true;

  let stopTracking;
  let activeSessionId;
  chrome.runtime.onMessage.addListener(({ target, type, sessionId, video }, _sender, respond) => {
    if (target !== "pointer-tracker") return;
    if (type === "start") {
      stopTracking?.().catch((error) => console.warn(error));
      const startedAt = performance.now();
      const tracking = startTracking(sessionId, startedAt, video);
      stopTracking = tracking.stop;
      activeSessionId = sessionId;
      tracking.ready.then(
        () => respond({ ok: true, startedAt, repliedAt: performance.now() }),
        (error) => {
          tracking.stop().catch((error) => console.warn(error));
          respond({ error: error.message });
        },
      );
      return true;
    } else if (type === "stop" && sessionId === activeSessionId) {
      const pending = stopTracking?.();
      stopTracking = undefined;
      activeSessionId = undefined;
      Promise.resolve(pending).then(() => respond({ ok: true }), (error) => respond({ error: error.message }));
      return true;
    }
  });

  // Keep the document's monotonic clock; the recorder aligns it at Start.
  function startTracking(sessionId, startedAt, video) {
    const listeners = new AbortController();
    const options = { capture: true, passive: true, signal: listeners.signal };
    let batch = [];
    let pending = Promise.resolve();
    let deliveryFailed = false;

    function flush() {
      if (!batch.length) return;
      const events = batch;
      batch = [];
      pending = pending.then(async () => {
        try {
          const { accepted } = await chrome.runtime.sendMessage({ target: "pointer-events", sessionId, events });
          if (!accepted) deliveryFailed = true;
        } catch (error) {
          deliveryFailed = true;
          console.warn("Demo-arc could not deliver pointer events.", error);
        }
      });
    }

    function add(type, event, data = {}, immediate = false) {
      const t = event?.timeStamp ?? performance.now();
      batch.push({ type, t, ...data });
      if (immediate || batch.length >= 256) flush();
    }

    function rect(element) {
      if (!(element instanceof Element)) return null;
      const { x, y, width, height } = element.getBoundingClientRect();
      return [x, y, width, height];
    }

    function targetOf(event) {
      const element = event.composedPath()[0];
      return element instanceof Element ? element : null;
    }

    function sensitive(element) {
      return element instanceof HTMLInputElement && element.type === "password";
    }

    function pointer(event) {
      return { x: event.clientX, y: event.clientY, pointerType: event.pointerType || "mouse" };
    }

    function viewport(event) {
      const view = window.visualViewport;
      const aspect = innerWidth / innerHeight;
      const videoAspect = video.width / video.height;
      const contentRect = videoAspect > aspect
        ? [(1 - aspect / videoAspect) / 2, 0, aspect / videoAspect, 1]
        : [0, (1 - videoAspect / aspect) / 2, 1, videoAspect / aspect];
      add("viewport", event ?? { timeStamp: startedAt }, {
        width: innerWidth, height: innerHeight, dpr: devicePixelRatio,
        videoRect: contentRect,
        scrollX, scrollY,
        visualViewport: view && {
          x: view.offsetLeft, y: view.offsetTop, width: view.width, height: view.height, scale: view.scale,
        },
      });
    }

    function delivered() {
      return pending.then(() => {
        if (deliveryFailed) throw new Error("Some pointer events could not be delivered.");
      });
    }

    function stop() {
      listeners.abort();
      clearInterval(timer);
      flush();
      return delivered();
    }

    function listen(target, type, handler) {
      target.addEventListener(type, (event) => {
        if (event.isTrusted) handler(event);
      }, options);
    }

    const timer = setInterval(flush, 200);
    viewport();
    flush();
    const ready = delivered();
    listen(window, "pointermove", (event) => {
      const coalesced = event.getCoalescedEvents?.();
      for (const point of coalesced?.length ? coalesced : [event]) add("pointermove", point, pointer(point));
    });
    for (const type of ["pointerdown", "pointerup", "pointercancel", "click", "auxclick", "dblclick", "contextmenu"]) {
      listen(window, type, (event) => {
        const element = targetOf(event);
        const hit = element?.closest("button,a,input,textarea,select,label,[role],[contenteditable]") || element;
        const keyboardClick = type === "click" && event.detail === 0 && !event.pointerType;
        add(type, event, {
          ...(keyboardClick ? { input: "keyboard" } : pointer(event)),
          button: event.button, detail: event.detail, rect: rect(hit),
        }, true);
      });
    }
    listen(window, "pointerover", (event) => {
      const element = targetOf(event);
      if (!element) return;
      // Store only the fallback cursor keyword, not a custom cursor URL.
      const cursor = getComputedStyle(element).cursor.split(",").at(-1).trim();
      add("cursor", event, { ...pointer(event), cursor });
    });
    listen(window, "pointerout", (event) => {
      if (!event.relatedTarget) add("leave", event, pointer(event), true);
    });
    listen(document, "visibilitychange", (event) => {
      if (document.visibilityState === "hidden") add("leave", event, {}, true);
      else viewport(event);
    });
    listen(window, "wheel", (event) => {
      add("wheel", event, {
        ...pointer(event), dx: event.deltaX, dy: event.deltaY, mode: event.deltaMode,
      });
    });
    listen(window, "scroll", (event) => {
      const element = event.target === document.scrollingElement ? null : targetOf(event);
      add("scroll", event, { x: element?.scrollLeft ?? scrollX, y: element?.scrollTop ?? scrollY, rect: rect(element) });
    });
    for (const type of ["focusin", "input", "keydown"]) {
      listen(window, type, (event) => {
        const element = targetOf(event);
        if (sensitive(element)) return;
        const editable = element && (element.isContentEditable || element.matches("textarea,input:not([readonly])"));
        const data = { rect: element === document.body || element === document.documentElement ? null : rect(element) };
        if (type === "keydown") {
          data.modifiers = ["Meta", "Control", "Alt", "Shift"].filter((key) => event.getModifierState(key));
          data.typing = Boolean(editable && !event.metaKey && !event.ctrlKey && !event.altKey &&
            (event.key.length === 1 || event.isComposing));
        }
        add(type, event, data);
      });
    }
    listen(document, "selectionchange", (event) => {
      const selection = document.getSelection();
      if (sensitive(document.activeElement) || !selection?.rangeCount || selection.isCollapsed) return;
      const { x, y, width, height } = selection.getRangeAt(0).getBoundingClientRect();
      add("selection", event, { rect: [x, y, width, height] });
    });
    listen(window, "resize", viewport);
    if (window.visualViewport) {
      listen(window.visualViewport, "resize", viewport);
      listen(window.visualViewport, "scroll", viewport);
    }
    listen(window, "pagehide", (event) => {
      add("pagehide", event);
      stop().catch((error) => console.warn(error));
    });

    return { stop, ready };
  }
})();
