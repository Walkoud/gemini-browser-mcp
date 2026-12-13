chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "inject") {
    executeGeminiPrompt(message.prompt, message.requestId);
  }
  if (message.action === "getMode") {
    sendResponse(detectGeminiMode());
    return true;
  }
});

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function detectGeminiMode() {
  try {
    const pill = document.querySelector('[data-test-id="logo-pill-label-container"]');
    if (!pill) return { model: 'unknown', extendedThinking: false };

    const primary = pill.querySelector('.picker-primary-text');
    const secondary = pill.querySelector('.picker-secondary-text');

    const model = primary?.textContent?.trim() || 'unknown';
    const thinking = secondary?.textContent?.trim() || '';

    return {
      model,
      extendedThinking: thinking.toLowerCase().includes('extended')
    };
  } catch {
    return { model: 'unknown', extendedThinking: false };
  }
}

async function executeGeminiPrompt(prompt, requestId) {
  try {
    await doInject(prompt, requestId);
  } catch (e) {
    console.error("[Gemini Bridge] Error:", e);
    chrome.runtime.sendMessage({ action: "response", text: `Error: ${e.message}`, requestId });
  }
}

async function doInject(prompt, requestId) {
  const mode = detectGeminiMode();
  const timeoutMs = mode.extendedThinking ? 600_000 : 180_000;
  console.log(`[Gemini Bridge] Mode: ${mode.model}${mode.extendedThinking ? ' + Extended' : ''}, timeout: ${timeoutMs / 1000}s`);

  // 1. Find input field
  const inputEl = findInput();
  if (!inputEl) throw new Error("Input field not found");

  // 2. Count existing response containers before sending
  const initialCount = document.querySelectorAll(".response-container").length;

  // 3. Paste prompt (clear leftovers from a previous unsent attempt first)
  inputEl.focus();
  document.execCommand("selectAll", false, null);
  document.execCommand("delete", false, null);
  document.execCommand("insertText", false, prompt);
  inputEl.dispatchEvent(new Event("input", { bubbles: true }));
  await sleep(800);

  // 4. Click send button (wait until it becomes enabled); fall back to Enter
  const sendBtn = await waitForSendButton(5000);
  if (sendBtn) {
    sendBtn.click();
  } else {
    console.warn("[Gemini Bridge] Send button not found, falling back to Enter key");
  }
  if (!sendBtn || !(await waitForSent(inputEl, initialCount, 4000))) {
    pressEnter(inputEl);
    if (!(await waitForSent(inputEl, initialCount, 4000))) {
      throw new Error("Prompt was not sent (send button not found or not clickable; UI may have changed)");
    }
  }

  // 5. Wait for new response container to appear and stabilize
  const response = await waitForNewResponse(initialCount, timeoutMs);
  if (!response) throw new Error("No response text extracted (timed out waiting for Gemini's reply)");

  chrome.runtime.sendMessage({
    action: "response",
    text: response,
    requestId,
    mode
  });
}

function findInput() {
  const selectors = [
    "rich-textarea [contenteditable]",
    "[contenteditable='true']",
    "textarea",
  ];
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (el && el.offsetParent !== null) return el;
  }
  return null;
}

const SEND_LABELS = ["send", "envoyer", "傳送", "送出", "提交", "发送", "發送", "送信", "전송", "enviar", "senden", "invia"];
const NOT_SEND_LABELS = ["stop", "停止", "microphone", "麥克風", "麦克风", "voice", "語音", "upload", "上傳", "上传", "tool", "工具", "menu", "選單"];

function isVisibleEnabled(el) {
  return el && el.offsetParent !== null && !el.disabled && el.getAttribute("aria-disabled") !== "true";
}

function labelOf(el) {
  return ((el.getAttribute("aria-label") || "") + " " + (el.getAttribute("mattooltip") || "") + " " + (el.title || "")).toLowerCase();
}

function findSendButton() {
  // 1. Known class names used by Gemini web
  for (const sel of ["button.send-button", "button[class*='send-button']", "[data-test-id='send-button']"]) {
    const el = document.querySelector(sel);
    if (isVisibleEnabled(el) && !NOT_SEND_LABELS.some((w) => labelOf(el).includes(w))) return el;
  }
  // 2. Localized aria-label / tooltip (zh-TW UI uses e.g. 「傳送訊息」)
  for (const btn of document.querySelectorAll("button")) {
    if (!isVisibleEnabled(btn)) continue;
    const label = labelOf(btn);
    if (!label.trim() || NOT_SEND_LABELS.some((w) => label.includes(w))) continue;
    if (SEND_LABELS.some((w) => label.includes(w))) return btn;
  }
  // 3. Material icon inside the button
  for (const icon of document.querySelectorAll("mat-icon[fonticon='send'], mat-icon[data-mat-icon-name='send'], mat-icon[fonticon='arrow_upward']")) {
    const btn = icon.closest("button");
    if (isVisibleEnabled(btn)) return btn;
  }
  return null;
}

async function waitForSendButton(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const btn = findSendButton();
    if (btn) return btn;
    await sleep(250);
  }
  return null;
}

function pressEnter(el) {
  el.focus();
  for (const type of ["keydown", "keypress", "keyup"]) {
    el.dispatchEvent(new KeyboardEvent(type, { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
  }
}

// Sent = a new response/query container appeared, or the input was cleared by Gemini.
async function waitForSent(inputEl, initialCount, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (document.querySelectorAll(".response-container").length > initialCount) return true;
    if (!(inputEl.innerText || inputEl.value || "").trim()) return true;
    await sleep(250);
  }
  return false;
}

async function waitForNewResponse(initialCount, timeoutMs) {
  return new Promise((resolve) => {
    let stableTimer = null;
    let lastText = "";
    let lastChange = Date.now();

    const obs = new MutationObserver(() => {
      const containers = document.querySelectorAll(".response-container");
      if (containers.length <= initialCount) return;

      const latest = containers[containers.length - 1];
      const markdown = latest.querySelector("message-content .markdown, .model-response-text .markdown");
      if (!markdown) return;

      const text = markdown.innerText?.trim() || "";
      if (!text) return;

      if (text !== lastText) {
        lastText = text;
        lastChange = Date.now();
        if (stableTimer) clearTimeout(stableTimer);
        stableTimer = setTimeout(() => {
          obs.disconnect();
          resolve(text);
        }, 3000);
      }
    });

    obs.observe(document.body, { childList: true, subtree: true, characterData: true });

    setTimeout(() => {
      obs.disconnect();
      if (stableTimer) clearTimeout(stableTimer);
      // Only accept text from a NEW response container; never fall back to the whole page (sidebar/history leak).
      const containers = document.querySelectorAll(".response-container");
      resolve(containers.length > initialCount ? extractLatestResponse() : "");
    }, timeoutMs);
  });
}

function extractLatestResponse() {
  const containers = document.querySelectorAll(".response-container");
  if (containers.length > 0) {
    const last = containers[containers.length - 1];
    const markdown = last.querySelector("message-content .markdown, .model-response-text .markdown");
    if (markdown) {
      const text = markdown.innerText?.trim();
      if (text) return text;
    }
    const content = last.querySelector(".response-container-content");
    if (content) {
      const text = content.innerText?.trim();
      if (text) return text;
    }
  }

  return "";
}
