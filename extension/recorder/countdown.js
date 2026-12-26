// Runs once in the selected tab. Its result tells the service worker when it can start capture.
(async function showCountdown() {
  const overlay = document.createElement("div");
  overlay.setAttribute("role", "status");
  Object.assign(overlay.style, {
    all: "initial",
    position: "fixed",
    top: "20px",
    left: "50%",
    transform: "translateX(-50%)",
    zIndex: "2147483647",
    padding: "12px 20px",
    borderRadius: "12px",
    background: "#312e81",
    color: "#fff",
    font: "600 18px/1.4 system-ui, sans-serif",
    boxShadow: "0 4px 16px #0004",
    pointerEvents: "none",
  });
  document.documentElement.append(overlay);

  try {
    for (let seconds = 3; seconds > 0; seconds--) {
      overlay.textContent = `Recording in ${seconds}`;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  } finally {
    overlay.remove();
  }

  return true;
})();
