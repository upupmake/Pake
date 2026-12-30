// Prefer native webview navigation over page JS so Ctrl+R / [ / ] still work
// on blank error shells (no JS context). Falls back to history/location when
// the IPC bridge is unavailable.
function nativeNavigate(action) {
  const invoke = window.__PAKE_NATIVE__?.core?.invoke;
  if (invoke) {
    invoke("webview_navigate", { action }).catch(() => {
      fallbackNavigate(action);
    });
    return;
  }
  fallbackNavigate(action);
}

function fallbackNavigate(action) {
  if (action === "reload") {
    window.location.reload();
  } else if (action === "back") {
    window.history.back();
  } else if (action === "forward") {
    window.history.forward();
  } else if (action === "home") {
    const homeUrl = packagedHomeUrl();
    if (homeUrl) {
      window.location.href = homeUrl;
    }
  }
}

// A page on another origin has no IPC, so it goes home by address. A local
// app's url is only a file name, which would resolve against the site the
// window is on; its bundled page lives where navigation.rs says it does.
function packagedHomeUrl() {
  const url = window.pakeConfig?.url;
  if (!url || window.pakeConfig?.url_type !== "local") {
    return url;
  }
  const base = /win/i.test(getDesktopPlatform())
    ? "http://tauri.localhost/"
    : "tauri://localhost/";
  // Same escaping as local_site::entry_path, so `chart #1.html` stays one file name.
  return (
    base + url.replace(/%/g, "%25").replace(/#/g, "%23").replace(/\?/g, "%3F")
  );
}

const shortcuts = {
  "[": () => nativeNavigate("back"),
  "]": () => nativeNavigate("forward"),
  "-": () => zoomOut(),
  "=": () => zoomIn(),
  "+": () => zoomIn(),
  0: () => setZoom("100%"),
  r: () => nativeNavigate("reload"),
  ArrowUp: () => scrollTo(0, 0),
  ArrowDown: () => scrollTo(0, document.body.scrollHeight),
};

function setZoom(zoom) {
  // Use native WebView zoom (WKWebView pageZoom / WebView2 ZoomFactor) instead of
  // CSS hacks. `transform: scale` and `html.style.zoom` break complex SPAs like
  // ChatGPT: the page shifts right on Windows and parts of the UI stop repainting
  // on macOS. Native zoom recalculates layout exactly like a browser does.
  const zoomPercent = normalizeZoomPercent(zoom);
  const normalizedZoom = `${zoomPercent}%`;
  window.__PAKE_NATIVE__?.core?.setZoom(zoomPercent).catch(() => {});

  try {
    window.localStorage.setItem("htmlZoom", normalizedZoom);
  } catch {}
}

function zoomCommon(zoomChange) {
  let currentZoom = "100%";
  try {
    currentZoom = window.localStorage.getItem("htmlZoom") || "100%";
  } catch {}
  setZoom(zoomChange(normalizeZoomPercent(currentZoom)));
}

function zoomIn() {
  zoomCommon((currentZoom) => `${Math.min(currentZoom + 10, 200)}%`);
}

function zoomOut() {
  zoomCommon((currentZoom) => `${Math.max(currentZoom - 10, 30)}%`);
}

function normalizeZoomPercent(zoom) {
  const parsed = parseFloat(zoom);
  return Number.isFinite(parsed) ? parsed : 100;
}

let pasteAsPlainTextPending = false;

function triggerPasteAsPlainText() {
  pasteAsPlainTextPending = true;
  document.execCommand("paste");
  setTimeout(() => {
    pasteAsPlainTextPending = false;
  }, 100);
}

function handleShortcut(event) {
  if (shortcuts[event.key]) {
    event.preventDefault();
    shortcuts[event.key]();
  }
}

// What the macOS app menu carries and Windows and Linux, with no menu, lacked:
// close the window, quit, copy the page address, as a browser's Ctrl+W, Ctrl+Q
// and Ctrl+L. A browser keeps all three for itself, so no page relies on them.
function closeCurrentWindow() {
  // close() raises the window's close request, so hide-on-close still applies.
  window.__PAKE_NATIVE__?.window?.getCurrentWindow?.()?.close?.();
}

function quitApp() {
  window.__PAKE_NATIVE__?.core?.invoke?.("quit_app")?.catch?.(() => {});
}

function copyPageAddress() {
  const address = window.location.href;
  const said = () =>
    window.pakeToast?.(window.pakeConfig?.texts?.copied || "Address copied");
  const fallback = () => {
    copyTextWithSelection(address);
    said();
  };
  const write = navigator.clipboard?.writeText?.(address);
  if (write?.then) {
    write.then(said, fallback);
  } else {
    fallback();
  }
}

function copyTextWithSelection(text) {
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.cssText = "position:fixed;top:0;left:0;opacity:0;";
  document.body.appendChild(field);
  field.select();
  document.execCommand("copy");
  field.remove();
}

const windowShortcuts = {
  w: closeCurrentWindow,
  q: quitApp,
  l: copyPageAddress,
};

function parseOpenUrlInput(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  if (trimmed.includes("://")) {
    try {
      const url = new URL(trimmed);
      return (url.protocol === "http:" || url.protocol === "https:") &&
        url.hostname
        ? url.href
        : null;
    } catch {
      return null;
    }
  }

  const authority = trimmed.split(/[/?#]/, 1)[0];
  if (!authority.startsWith("[") && authority.includes(":")) {
    const colon = authority.indexOf(":");
    const port = authority.slice(colon + 1);
    if (!/^\d+$/.test(port)) return null;
  }

  try {
    const url = new URL(`https://${trimmed}`);
    const host = url.hostname.toLowerCase();
    const looksLikeHost =
      host === "localhost" || host.includes(".") || host.startsWith("[");
    return looksLikeHost ? url.href : null;
  } catch {
    return null;
  }
}

function openUrlPrompt() {
  if (typeof window.prompt !== "function") return;
  const message =
    window.pakeConfig?.texts?.open_url ||
    "Enter the web address to open in this window";
  const entered = window.prompt(message, "");
  const target = parseOpenUrlInput(entered);
  if (target) {
    window.location.href = target;
  }
}

const shiftShortcuts = {
  h: () => nativeNavigate("home"),
  l: openUrlPrompt,
};

const altShortcuts = {
  ArrowLeft: () => nativeNavigate("back"),
  ArrowRight: () => nativeNavigate("forward"),
};

// The page gets these keys first: this listens on window for keydown in the
// bubble phase, after the page's own handlers, and leaves alone a key the page
// prevented. A web terminal or editor that takes Ctrl+W (delete a word), Ctrl+L
// (clear) or Alt+Left (word left) on keydown keeps it, as find.js does for Ctrl+F.
function handleWindowShortcut(event) {
  if (!isNonMacDesktop() || event.defaultPrevented || event.repeat) {
    return;
  }

  let action;
  if (event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey) {
    action = windowShortcuts[event.key?.toLowerCase?.()];
  } else if (
    event.ctrlKey &&
    event.shiftKey &&
    !event.altKey &&
    !event.metaKey
  ) {
    // A window the page opened, such as a sign-in popup, is not the app's.
    action = window.pakeConfig?.page_popup
      ? undefined
      : shiftShortcuts[event.key?.toLowerCase?.()];
  } else if (
    event.altKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.metaKey
  ) {
    action = altShortcuts[event.key];
  }
  if (!action) {
    return;
  }

  event.preventDefault();
  action();
}

const EDITABLE_SKIPPED_SHORTCUTS = new Set(["ArrowUp", "ArrowDown", "[", "]"]);

function handleWebShortcut(event) {
  if (event.defaultPrevented || event.altKey) {
    return;
  }
  if (event.shiftKey && event.key !== "+") {
    return;
  }
  if (
    EDITABLE_SKIPPED_SHORTCUTS.has(event.key) &&
    isEditableElement(document.activeElement)
  ) {
    return;
  }

  if (isNonMacDesktop() && event.ctrlKey && !event.metaKey) {
    handleShortcut(event);
    return;
  }

  const isMac = /mac/i.test(getDesktopPlatform());
  const isMacScrollShortcut =
    event.key === "ArrowUp" || event.key === "ArrowDown";
  if (isMac && event.metaKey && !event.ctrlKey && isMacScrollShortcut) {
    handleShortcut(event);
  }
}

function toggleNativeFullscreen(appWindow) {
  appWindow
    .isFullscreen()
    .then((fullscreen) => {
      if (document.fullscreenElement && document.exitFullscreen) {
        return document.exitFullscreen();
      }
      return appWindow.setFullscreen(!fullscreen);
    })
    .catch((error) => {
      console.warn("[Pake] Failed to toggle native fullscreen:", error);
    });
}

function handleWindowFullscreenShortcut(event) {
  if (
    !event.isTrusted ||
    event.repeat ||
    event.key !== "F11" ||
    !isNonMacDesktop()
  ) {
    return;
  }

  const appWindow = window.__PAKE_NATIVE__?.window?.getCurrentWindow?.();
  if (!appWindow) {
    return;
  }

  event.preventDefault();
  event.stopImmediatePropagation();
  toggleNativeFullscreen(appWindow);
}

function getDesktopPlatform() {
  return (
    navigator.userAgentData?.platform ||
    navigator.platform ||
    navigator.userAgent
  );
}

function isNonMacDesktop() {
  return /win|linux/i.test(getDesktopPlatform());
}

function hasImmersiveHeader(config = window["pakeConfig"] || {}) {
  return /mac/i.test(getDesktopPlatform())
    ? config.hide_title_bar === true
    : config.hide_window_decorations === true;
}

function isEditableElement(element) {
  if (!element) return false;

  const tagName = element.tagName;
  return (
    tagName === "INPUT" || tagName === "TEXTAREA" || element.isContentEditable
  );
}

function hasSelectedText() {
  return Boolean(window.getSelection?.()?.toString());
}

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

function isTextInputElement(element) {
  return (
    element?.tagName === "INPUT" &&
    !NON_TEXT_INPUT_TYPES.has((element.type || "text").toLowerCase())
  );
}

function selectEditableElement(element) {
  if (typeof element.select === "function") {
    element.select();
    return true;
  }

  if (element.isContentEditable) {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection?.();
    if (!selection) return false;

    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  }

  return false;
}

function canPasteIntoEditableElement(element) {
  if (!isEditableElement(element)) return false;

  if (element.tagName === "INPUT") {
    return (
      isTextInputElement(element) &&
      element.disabled !== true &&
      element.readOnly !== true
    );
  }

  if (element.tagName === "TEXTAREA") {
    return element.disabled !== true && element.readOnly !== true;
  }

  return true;
}

function insertTextIntoEditableElement(element, text) {
  if (!text) return false;

  if (document.execCommand("insertText", false, text)) {
    return true;
  }

  if (
    element &&
    (isTextInputElement(element) || element.tagName === "TEXTAREA") &&
    typeof element.setRangeText === "function"
  ) {
    const valueLength =
      typeof element.value === "string" ? element.value.length : 0;
    const start =
      typeof element.selectionStart === "number"
        ? element.selectionStart
        : valueLength;
    const end =
      typeof element.selectionEnd === "number" ? element.selectionEnd : start;
    element.setRangeText(text, start, end, "end");
    element.dispatchEvent?.(new Event("input", { bubbles: true }));
    return true;
  }

  return false;
}

let clipboardPasteFallbackTarget;
let clipboardPasteFallbackArmedAt = 0;
// An armed fallback older than this is a leftover from a keyup the window
// never saw (alt-tab mid-press); firing it on a later plain "v" keyup would
// paste unexpectedly.
const CLIPBOARD_PASTE_FALLBACK_TTL_MS = 5000;

function pasteClipboardText(activeElement) {
  const readText = navigator.clipboard?.readText;
  if (typeof readText !== "function") {
    return;
  }

  readText
    .call(navigator.clipboard)
    .then((text) => {
      insertTextIntoEditableElement(activeElement, text);
    })
    .catch(() => {});
}

function handleClipboardShortcut(event) {
  if (
    event.isTrusted !== true ||
    !isNonMacDesktop() ||
    !event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.shiftKey
  ) {
    return false;
  }

  const key = event.key?.toLowerCase();
  const activeElement = document.activeElement;
  const isEditable = isEditableElement(activeElement);

  if (key === "c" && (isEditable || hasSelectedText())) {
    document.execCommand("copy");
    event.preventDefault();
    return true;
  }

  if (key === "x" && isEditable) {
    document.execCommand("cut");
    event.preventDefault();
    return true;
  }

  if (key === "v" && canPasteIntoEditableElement(activeElement)) {
    // Let the native WebView paste event run first so images, files, and rich
    // clipboard formats remain intact. If the platform does not emit paste,
    // keyup applies the existing text-only fallback. Key-repeat must not
    // re-arm: after a native paste already fired and disarmed the fallback,
    // a repeat keydown re-arming it would make keyup paste text a second
    // time. Repeats only refresh the TTL of a still-armed target.
    if (!event.repeat) {
      clipboardPasteFallbackTarget = activeElement;
      clipboardPasteFallbackArmedAt = Date.now();
    } else if (clipboardPasteFallbackTarget === activeElement) {
      clipboardPasteFallbackArmedAt = Date.now();
    }
    return false;
  }

  if (key === "a" && isEditable && selectEditableElement(activeElement)) {
    event.preventDefault();
    return true;
  }

  return false;
}

function handleClipboardPasteFallback(event) {
  if (
    event.isTrusted !== true ||
    !isNonMacDesktop() ||
    event.key?.toLowerCase() !== "v"
  ) {
    return false;
  }

  const activeElement = clipboardPasteFallbackTarget;
  const armedAt = clipboardPasteFallbackArmedAt;
  clipboardPasteFallbackTarget = undefined;
  if (
    !activeElement ||
    Date.now() - armedAt > CLIPBOARD_PASTE_FALLBACK_TTL_MS ||
    document.activeElement !== activeElement ||
    !canPasteIntoEditableElement(activeElement)
  ) {
    return false;
  }

  pasteClipboardText(activeElement);
  return true;
}

function handlePaste(event) {
  clipboardPasteFallbackTarget = undefined;
  if (!pasteAsPlainTextPending) return;

  event.preventDefault();
  event.stopImmediatePropagation();

  const text = event.clipboardData?.getData("text/plain") || "";
  if (text) {
    document.execCommand("insertText", false, text);
  }
}

const DOWNLOADABLE_FILE_EXTENSIONS = {
  documents: [
    "pdf",
    "doc",
    "docx",
    "xls",
    "xlsx",
    "ppt",
    "pptx",
    "txt",
    "rtf",
    "odt",
    "ods",
    "odp",
    "pages",
    "numbers",
    "key",
    "epub",
    "mobi",
  ],
  archives: [
    "zip",
    "rar",
    "7z",
    "tar",
    "gz",
    "gzip",
    "bz2",
    "xz",
    "lzma",
    "deb",
    "rpm",
    "pkg",
    "msi",
    "exe",
    "dmg",
    "apk",
    "ipa",
  ],
  // Navigable web formats (json/xml/js/css/html and friends) are intentionally
  // omitted: documentation and SPA content negotiation often serve them as
  // in-app pages. Real file downloads still match via the download attribute,
  // ?download / ?attachment, or binary extensions below.
  data: ["csv", "sql", "db", "sqlite"],
  scripts: ["sh", "bat", "ps1"],
  fonts: ["ttf", "otf", "woff", "woff2", "eot"],
  design: ["ai", "psd", "sketch", "fig", "xd"],
  system: [
    "iso",
    "img",
    "bin",
    "torrent",
    "jar",
    "war",
    "indd",
    "fla",
    "swf",
    "raw",
  ],
};

const ALL_DOWNLOADABLE_EXTENSIONS = Object.values(
  DOWNLOADABLE_FILE_EXTENSIONS,
).flat();

const PREVIEWABLE_MEDIA_EXTENSIONS = [
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "bmp",
  "tiff",
  "tif",
  "avif",
  "heic",
  "heif",
  "mp4",
  "webm",
  "mov",
  "m4v",
  "mkv",
  "avi",
  "ogv",
  "mp3",
  "wav",
  "ogg",
  "flac",
  "aac",
  "m4a",
];

// Path fragments that often host real file downloads. Keep this list empty:
// SPA routes such as "/assets/", "/dist/", "/files/", "/releases/",
// "/attachments/", and "/download/" (e.g. "/download/mac") have been mistaken
// for downloads in the wild. Real downloads still match via the download
// attribute, ?download / ?attachment query hints, or file extensions.
const DOWNLOAD_PATH_PATTERNS = [];

// User notification helper. Rust download_file already shows an in-page toast
// on failure via show_toast, so avoid raising a second Web Notification (which
// would also increment the Dock unread badge).
function showDownloadError(filename) {
  console.error(`Download failed: ${filename}`);
}

function getExtension(url) {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    const extensionIndex = pathname.lastIndexOf(".");
    return extensionIndex > -1 ? pathname.slice(extensionIndex + 1) : "";
  } catch (e) {
    return "";
  }
}

function isPreviewableMedia(url) {
  const extension = getExtension(url);
  return PREVIEWABLE_MEDIA_EXTENSIONS.includes(extension);
}

// Unified file detection - replaces both isDownloadLink and isFileLink
function isDownloadableFile(url) {
  try {
    const extension = getExtension(url);
    if (PREVIEWABLE_MEDIA_EXTENSIONS.includes(extension)) {
      return false;
    }

    const urlObj = new URL(url);
    const hasDownloadHints =
      urlObj.searchParams.has("download") ||
      urlObj.searchParams.has("attachment");

    if (hasDownloadHints) {
      return true;
    }

    return (
      ALL_DOWNLOADABLE_EXTENSIONS.includes(extension) ||
      DOWNLOAD_PATH_PATTERNS.some((pattern) =>
        urlObj.pathname.toLowerCase().includes(pattern),
      )
    );
  } catch (e) {
    return false;
  }
}

function normalizeAnchorHref(rawHref) {
  return typeof rawHref === "string" ? rawHref.trim() : "";
}

function shouldBypassPakeLinkHandling(rawHref) {
  const normalizedHref = normalizeAnchorHref(rawHref).toLowerCase();
  if (!normalizedHref) {
    return false;
  }

  return (
    normalizedHref.startsWith("javascript:") || normalizedHref.startsWith("#")
  );
}

function shouldNavigateAuthInCurrentWindow() {
  // WKWebView can abort on auth popups, while WebKitGTK may return a truthy
  // proxy even when the native side denies the window. Keep those platforms
  // in-place without changing the working WebView2 popup path on Windows.
  return /mac|linux/i.test(getDesktopPlatform());
}

function canNavigateAuthUrl(url) {
  const normalizedUrl = normalizeAnchorHref(url).toLowerCase();
  return normalizedUrl !== "" && normalizedUrl !== "about:blank";
}

function isAppleAuthPopup(url, name) {
  if (name === "AppleAuthentication") {
    return true;
  }

  try {
    return (
      new URL(url, window.location.href).hostname.toLowerCase() ===
      "appleid.apple.com"
    );
  } catch (error) {
    return false;
  }
}

function navigateInCurrentWindow(url) {
  window.location.href = url;
  return window;
}

function openAuthNavigation(originalWindowOpen, url, name, specs) {
  if (isAppleAuthPopup(url, name)) {
    const authWindow = originalWindowOpen.call(window, url, name, specs);
    if (authWindow) {
      return authWindow;
    }
  }

  if (shouldNavigateAuthInCurrentWindow() && canNavigateAuthUrl(url)) {
    return navigateInCurrentWindow(url);
  }

  const authWindow = originalWindowOpen.call(window, url, name, specs);
  if (!authWindow) {
    return navigateInCurrentWindow(url);
  }

  return authWindow;
}

// A popup's page closes itself the moment it has answered its opener, often
// in its first script, while an IPC call of that page load is still out:
// Tauri's notification plugin asks for its permission in every document.
// WebKit cancels a closing page's requests, and on macOS the answer to a
// cancelled IPC request ends the whole app, because the release profile
// cannot catch the exception WebKit raises for it (measured: every sign-in
// popup that closed itself took the app with it). The answer takes a couple
// of milliseconds, so the close waits them out. Every top-level page gets
// the wait: a popup opened with noopener has no window.opener to tell it by.
// In the main window it is a precaution only; a first page that closed
// itself there did not end the app in three runs without it.
const WINDOW_CLOSE_DELAY_MS = 150;
function isTopWindow() {
  return !window.top || window === window.top;
}

function deferWindowClose() {
  if (!isTopWindow() || typeof window.close !== "function") return;
  if (!/mac/i.test(getDesktopPlatform())) return;
  const nativeClose = window.close.bind(window);
  let pending = false;
  window.close = function () {
    if (pending) return;
    pending = true;
    setTimeout(() => {
      pending = false;
      nativeClose();
    }, WINDOW_CLOSE_DELAY_MS);
  };
}
deferWindowClose();

// Install the receiver at document start: a subframe can open a link before
// the main page's DOMContentLoaded routing setup has run.
let openFrameLink = null;
const pendingFrameLinks = [];
function isDescendantFrame(source, parent = window) {
  for (let index = 0; index < parent.frames.length; index++) {
    const frame = parent.frames[index];
    if (frame === source || isDescendantFrame(source, frame)) return true;
  }
  return false;
}
function routeFrameLink(source, href) {
  try {
    // Recheck on delivery because the frame may have been removed meanwhile.
    if (!isDescendantFrame(source)) return;
    const url = new URL(href);
    if (!["http:", "https:", "mailto:", "tel:"].includes(url.protocol)) return;
    if (openFrameLink) {
      openFrameLink.call(window, url.href, "_blank");
    } else {
      pendingFrameLinks.push({ source, href: url.href });
    }
  } catch (error) {
    console.error("[Pake] Failed to route frame link:", error);
  }
}
if (isTopWindow()) {
  window.addEventListener("message", (event) => {
    if (
      event.data?.type !== "pake:frame-external-link" ||
      typeof event.data.url !== "string" ||
      !event.source ||
      event.source === window
    )
      return;
    // A click in a frame also activates the pages above it, so a message with
    // no recent click behind it is a frame, an ad for one, opening the browser
    // by itself. WebKit before macOS 13.3 cannot tell and keeps the old answer.
    if (window.navigator?.userActivation?.isActive === false) return;
    routeFrameLink(event.source, event.data.url);
  });
  window.addEventListener("pagehide", () => {
    pendingFrameLinks.length = 0;
  });
}

document.addEventListener("DOMContentLoaded", () => {
  const tauri = window.__PAKE_NATIVE__;
  const appWindow = tauri.window.getCurrentWindow();
  const invoke = tauri.core.invoke;
  const pakeConfig = window["pakeConfig"] || {};
  const forceInternalNavigation = pakeConfig.force_internal_navigation === true;
  const matchesInternalUrl = createInternalUrlMatcher(
    pakeConfig.internal_url_regex,
  );
  const topWindow = isTopWindow();

  if (topWindow) {
    if (!document.getElementById("pake-top-dom") && hasImmersiveHeader()) {
      const topDom = document.createElement("div");
      topDom.id = "pake-top-dom";
      document.body.appendChild(topDom);
    }

    const domEl = document.getElementById("pake-top-dom");

    if (domEl) {
      domEl.addEventListener("touchstart", () => {
        appWindow.startDragging();
      });

      domEl.addEventListener("mousedown", (e) => {
        e.preventDefault();
        if (e.buttons === 1 && e.detail !== 2) {
          appWindow.startDragging();
        }
      });

      domEl.addEventListener("dblclick", () => {
        if (/mac/i.test(getDesktopPlatform())) {
          invoke("titlebar_double_click").catch(() => {});
        } else {
          toggleNativeFullscreen(appWindow);
        }
      });
    }

    if (window["pakeConfig"]?.disabled_web_shortcuts !== true) {
      document.addEventListener(
        "keydown",
        handleWindowFullscreenShortcut,
        true,
      );
      document.addEventListener("keydown", handleWebShortcut);
      window.addEventListener("keydown", handleWindowShortcut);
    }
  }

  document.addEventListener("keydown", handleClipboardShortcut, true);
  document.addEventListener("keyup", handleClipboardPasteFallback, true);
  document.addEventListener("paste", handlePaste, true);

  // Trigger a native browser download via a transient anchor click. The Rust
  // on_download handler then writes the file to the Downloads folder. This is
  // used for blob:/data: URLs because routing their bytes through the Tauri
  // IPC fails on strict-CSP sites (e.g. Gemini), whose connect-src blocks the
  // IPC origin. It also handles attachments when remote IPC is denied.
  const nativeDownloadAnchors = new WeakSet();
  function triggerNativeDownload(url, filename) {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename || "";
    anchor.style.display = "none";
    nativeDownloadAnchors.add(anchor);
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  }

  // process special download protocol['data:','blob:']
  const isSpecialDownload = (url) =>
    ["blob", "data"].some((protocol) => url.startsWith(protocol));

  // Cmd/Ctrl+click is a browser "open related" gesture, not "save as".
  // Only the download attribute and downloadable-file heuristics force a
  // download; modifiers must not rewrite ordinary navigation.
  const isDownloadRequired = (url, anchorElement, _e) =>
    Boolean(anchorElement.download) || isDownloadableFile(url);

  const downloadPromptEnabled = () =>
    topWindow && window.pakeDownloadPrompt === true;

  let cancelActiveDownloadPrompt = null;

  // OneTeam-style save prompt shown before a download starts. Rendered in a
  // shadow root so the host page's CSS cannot alter the dialog.
  function showDownloadPrompt(filename) {
    if (!downloadPromptEnabled()) return Promise.resolve("save");
    if (cancelActiveDownloadPrompt) cancelActiveDownloadPrompt();
    return new Promise((resolve) => {
      const host = document.createElement("div");
      host.id = "pake-download-dialog-host";
      host.style.cssText = "position:fixed;inset:0;z-index:2147483647;";
      host.addEventListener("click", (event) => event.stopPropagation());
      const shadow = host.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      style.textContent = `
        :host { all: initial; }
        .pake-dl-overlay {
          position: fixed;
          inset: 0;
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 22px;
          box-sizing: border-box;
          background: rgba(14, 20, 34, 0.48);
          backdrop-filter: blur(8px);
          -webkit-backdrop-filter: blur(8px);
          color: #151a28;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI",
            "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
          animation: pake-dl-fade 0.16s ease-out;
        }
        .pake-dl-overlay *,
        .pake-dl-overlay *::before,
        .pake-dl-overlay *::after { box-sizing: border-box; }
        .pake-dl-card {
          width: min(430px, 100%);
          max-height: calc(100vh - 44px);
          padding: 22px;
          overflow-y: auto;
          border: 1px solid rgba(255, 255, 255, 0.5);
          border-radius: 20px;
          background: #fff;
          box-shadow: 0 30px 90px rgba(9, 14, 28, 0.22);
          animation: pake-dl-rise 0.18s ease-out;
        }
        .pake-dl-head { display: flex; align-items: flex-start; gap: 12px; }
        .pake-dl-head-icon {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          flex: 0 0 auto;
          width: 38px;
          height: 38px;
          border-radius: 12px;
          background: #eef0ff;
          color: #5b5bd6;
        }
        .pake-dl-head-icon svg,
        .pake-dl-file-icon svg,
        .pake-dl-choice-icon svg {
          width: 20px;
          height: 20px;
          fill: none;
          stroke: currentColor;
          stroke-width: 1.8;
          stroke-linecap: round;
          stroke-linejoin: round;
        }
        .pake-dl-file-icon svg,
        .pake-dl-choice-icon svg { width: 18px; height: 18px; }
        .pake-dl-head-text { flex: 1 1 auto; min-width: 0; }
        .pake-dl-head-text h2 {
          margin: 0;
          color: #151a28;
          font-size: 16px;
          font-weight: 750;
          letter-spacing: -0.02em;
          line-height: 1.35;
        }
        .pake-dl-head-text p {
          margin: 3px 0 0;
          color: #788196;
          font-size: 12px;
          line-height: 1.45;
        }
        .pake-dl-close {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          flex: 0 0 auto;
          width: 28px;
          height: 28px;
          margin: -3px -5px 0 0;
          padding: 0;
          border: 0;
          border-radius: 8px;
          background: transparent;
          color: #788196;
          cursor: pointer;
        }
        .pake-dl-close:hover { background: #f8f9fc; color: #151a28; }
        .pake-dl-close svg {
          width: 16px;
          height: 16px;
          fill: none;
          stroke: currentColor;
          stroke-width: 1.8;
          stroke-linecap: round;
        }
        .pake-dl-file {
          display: flex;
          align-items: center;
          gap: 10px;
          margin-top: 16px;
          padding: 10px 12px;
          border: 1px solid #e6e9f0;
          border-radius: 12px;
          background: #f8f9fc;
        }
        .pake-dl-file-icon {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          flex: 0 0 auto;
          width: 28px;
          height: 28px;
          border-radius: 8px;
          background: #fff;
          color: #788196;
          box-shadow: 0 1px 2px rgba(20, 26, 40, 0.04);
        }
        .pake-dl-file-name {
          display: -webkit-box;
          min-width: 0;
          overflow: hidden;
          color: #151a28;
          font-size: 13px;
          font-weight: 600;
          line-height: 1.45;
          overflow-wrap: anywhere;
          -webkit-box-orient: vertical;
          -webkit-line-clamp: 2;
        }
        .pake-dl-choices {
          display: flex;
          flex-direction: column;
          gap: 10px;
          margin-top: 16px;
        }
        .pake-dl-choice {
          display: flex;
          align-items: center;
          gap: 12px;
          width: 100%;
          padding: 12px 14px;
          border: 1px solid #e6e9f0;
          border-radius: 14px;
          background: #fff;
          color: #151a28;
          cursor: pointer;
          font: inherit;
          text-align: left;
          transition: border-color 0.15s ease, background 0.15s ease,
            box-shadow 0.15s ease, transform 0.15s ease;
        }
        .pake-dl-choice:hover { border-color: #cfd3e8; background: #f8f9fc; }
        .pake-dl-choice:active { transform: translateY(1px); }
        .pake-dl-choice:focus-visible,
        .pake-dl-close:focus-visible,
        .pake-dl-cancel:focus-visible {
          outline: 2px solid #5b5bd6;
          outline-offset: 2px;
        }
        .pake-dl-choice-icon {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          flex: 0 0 auto;
          width: 34px;
          height: 34px;
          border-radius: 10px;
          background: #eef0ff;
          color: #5b5bd6;
        }
        .pake-dl-choice-text {
          display: flex;
          flex: 1 1 auto;
          flex-direction: column;
          gap: 2px;
          min-width: 0;
        }
        .pake-dl-choice-text strong {
          font-size: 13px;
          font-weight: 650;
          line-height: 1.4;
        }
        .pake-dl-choice-text small {
          color: #788196;
          font-size: 11px;
          line-height: 1.45;
        }
        .pake-dl-choice-arrow {
          flex: 0 0 auto;
          color: #b3bac9;
          font-size: 18px;
          line-height: 1;
        }
        .pake-dl-choice.primary {
          border-color: transparent;
          background: #5b5bd6;
          color: #fff;
          box-shadow: 0 10px 24px rgba(91, 91, 214, 0.22);
        }
        .pake-dl-choice.primary:hover {
          border-color: transparent;
          background: #4646b8;
        }
        .pake-dl-choice.primary .pake-dl-choice-icon {
          background: rgba(255, 255, 255, 0.16);
          color: #fff;
        }
        .pake-dl-choice.primary .pake-dl-choice-text small {
          color: rgba(255, 255, 255, 0.78);
        }
        .pake-dl-choice.primary .pake-dl-choice-arrow {
          color: rgba(255, 255, 255, 0.7);
        }
        .pake-dl-choice.primary:focus-visible { outline-color: #4646b8; }
        .pake-dl-foot { display: flex; justify-content: flex-end; margin-top: 14px; }
        .pake-dl-cancel {
          padding: 7px 10px;
          border: 0;
          border-radius: 8px;
          background: transparent;
          color: #788196;
          cursor: pointer;
          font: inherit;
          font-size: 12px;
        }
        .pake-dl-cancel:hover { background: #f8f9fc; color: #151a28; }
        @keyframes pake-dl-fade { from { opacity: 0; } to { opacity: 1; } }
        @keyframes pake-dl-rise {
          from { opacity: 0; transform: translateY(8px) scale(0.98); }
          to { opacity: 1; transform: none; }
        }
        @media (prefers-reduced-motion: reduce) {
          .pake-dl-overlay, .pake-dl-card { animation: none; }
        }
        @media (max-width: 480px) {
          .pake-dl-overlay { padding: 14px; }
          .pake-dl-card { padding: 18px; border-radius: 18px; }
        }
      `;
      const overlay = document.createElement("div");
      overlay.className = "pake-dl-overlay";
      overlay.innerHTML = `
        <div class="pake-dl-card" role="dialog" aria-modal="true"
          aria-labelledby="pake-dl-title">
          <div class="pake-dl-head">
            <span class="pake-dl-head-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 19h14"/></svg>
            </span>
            <div class="pake-dl-head-text">
              <h2 id="pake-dl-title">下载文件</h2>
              <p>选择文件的保存方式</p>
            </div>
            <button type="button" class="pake-dl-close" data-cancel aria-label="关闭">
              <svg viewBox="0 0 24 24"><path d="m6 6 12 12M18 6 6 18"/></svg>
            </button>
          </div>
          <div class="pake-dl-file">
            <span class="pake-dl-file-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>
            </span>
            <span class="pake-dl-file-name"></span>
          </div>
          <div class="pake-dl-choices">
            <button type="button" class="pake-dl-choice" data-choice="save">
              <span class="pake-dl-choice-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 19h14"/></svg>
              </span>
              <span class="pake-dl-choice-text">
                <strong>保存</strong>
                <small>直接保存到默认下载目录</small>
              </span>
              <span class="pake-dl-choice-arrow" aria-hidden="true">›</span>
            </button>
            <button type="button" class="pake-dl-choice primary" data-choice="save-as">
              <span class="pake-dl-choice-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 11v5"/><path d="m9.5 13.5 2.5 2.5 2.5-2.5"/></svg>
              </span>
              <span class="pake-dl-choice-text">
                <strong>另存为…</strong>
                <small>选择保存位置和文件名</small>
              </span>
              <span class="pake-dl-choice-arrow" aria-hidden="true">›</span>
            </button>
          </div>
          <div class="pake-dl-foot">
            <button type="button" class="pake-dl-cancel" data-cancel>取消</button>
          </div>
        </div>
      `;
      shadow.appendChild(style);
      shadow.appendChild(overlay);
      const nameEl = overlay.querySelector(".pake-dl-file-name");
      if (nameEl) {
        const label = filename || "未命名文件";
        nameEl.textContent = label;
        nameEl.title = label;
      }
      const previousFocus = document.activeElement;
      let done = false;
      function finish(choice) {
        if (done) return;
        done = true;
        if (cancelActiveDownloadPrompt === cancelPrompt) {
          cancelActiveDownloadPrompt = null;
        }
        document.removeEventListener("keydown", onKey, true);
        host.remove();
        if (previousFocus && typeof previousFocus.focus === "function") {
          try { previousFocus.focus(); } catch {}
        }
        resolve(choice);
      }
      function cancelPrompt() { finish(null); }
      cancelActiveDownloadPrompt = cancelPrompt;
      function onKey(event) {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          cancelPrompt();
          return;
        }
        if (event.key === "Tab") {
          const focusables = Array.from(overlay.querySelectorAll("button"));
          if (!focusables.length) return;
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          if (event.shiftKey && shadow.activeElement === first) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && shadow.activeElement === last) {
            event.preventDefault();
            first.focus();
          }
        }
      }
      overlay.addEventListener("click", (event) => {
        if (event.target === overlay) cancelPrompt();
      });
      overlay.querySelectorAll("[data-choice]").forEach((button) => {
        button.addEventListener("click", () => {
          finish(button.getAttribute("data-choice"));
        });
      });
      overlay.querySelectorAll("[data-cancel]").forEach((button) => {
        button.addEventListener("click", () => cancelPrompt());
      });
      document.addEventListener("keydown", onKey, true);
      (document.body || document.documentElement).appendChild(host);
      const defaultButton = overlay.querySelector('[data-choice="save"]');
      if (defaultButton) defaultButton.focus();
    });
  }

  const handleExternalLink = (url) => {
    // Don't try to open blob: or data: URLs with shell
    if (isSpecialDownload(url)) {
      console.warn("Cannot open special URL with shell:", url);
      return;
    }

    // WebView2 runs this script in subframes too, where IPC is denied for the
    // frame's own origin. Hand the link to the top page like frame_links.js.
    if (!topWindow) {
      window.top.postMessage({ type: "pake:frame-external-link", url }, "*");
      return;
    }

    tauri.core.openExternal(url).catch((error) => {
      console.error("Failed to open URL with opener:", url, error);
    });
  };

  const isNativeDownload = (url) =>
    window.pakeNativeDownloads === true &&
    (isSpecialDownload(url) ||
      new URL(url, window.location.href).origin === window.location.origin);

  function invokeDownloadFile(url, filename, saveAs = false) {
    return invoke("download_file", {
      params: {
        url,
        filename,
        user_agent: navigator.userAgent,
        page_url: window.location.href,
        save_as: saveAs,
      },
    }).catch((error) => {
      // Debug and release builds have different ACL rejection messages.
      // Let the browser handle attachments without granting remote IPC.
      if (/^(?:Command )?download_file not allowed\b/.test(String(error))) {
        if (saveAs) return chooseNativeDownloadAs(url, filename);
        triggerNativeDownload(url, filename);
        return;
      }
      console.error("Failed to download file:", filename, error);
      showDownloadError(filename);
    });
  }

  async function chooseNativeDownloadAs(url, filename) {
    try {
      const path = await invoke("choose_download_path", { filename });
      if (!path) return;
      await invoke("set_native_download_path", { path });
      triggerNativeDownload(url, filename);
    } catch (error) {
      console.error("Failed to choose download path:", filename, error);
      showDownloadError(filename);
    }
  }

  function downloadFile(url, filename, saveAs = false) {
    // download attributes reliably force same-origin resources to save instead
    // of navigating. Cross-origin resources retain the HTTP fallback because
    // browsers can ignore their download attribute (including PDFs and images).
    if (isNativeDownload(url)) {
      if (!saveAs) {
        triggerNativeDownload(url, filename);
        return Promise.resolve();
      }
      return chooseNativeDownloadAs(url, filename);
    }
    return invokeDownloadFile(url, filename, saveAs);
  }

  const isInternalUrl = (url) =>
    matchesInternalUrl(
      url,
      topWindow
        ? window.location.href
        : window.pakeConfig?.url || window.location.href,
    );

  // Preview a plain click only. The new-tab targets are routed before media
  // and download handling in detectAnchorElementClick, not after it.
  if (topWindow && !forceInternalNavigation) {
    let timer, hint, observer, pointerY;
    const dismiss = () => {
      if (!timer && !hint) return;
      clearTimeout(timer);
      observer?.disconnect();
      if (hint?.parentNode) hint.remove();
      hint = observer = timer = undefined;
    };
    const positionHint = () => {
      const nearBottom =
        pointerY >= window.innerHeight - hint.offsetHeight - 24;
      if (nearBottom === (hint.style.bottom === "auto")) return;
      hint.style.bottom = nearBottom ? "auto" : "12px";
      hint.style.top = nearBottom ? "12px" : "auto";
    };
    const show = (anchor) => {
      timer = undefined;
      if (!anchor.isConnected || !document.body || document.hidden) return;
      if (shouldBypassPakeLinkHandling(anchor.getAttribute("href"))) return;
      let url;
      try {
        url = new URL(anchor.href);
      } catch {
        return;
      }
      if (!["http:", "https:"].includes(url.protocol)) return;
      if (anchor.target !== "_blank" && anchor.target !== "_new") {
        if (anchor.target && anchor.target !== "_self") return;
        if (
          isDownloadRequired(url.href, anchor) ||
          isPreviewableMedia(url.href)
        )
          return;
      }
      if (window.isAuthLink(url.href) || isInternalUrl(url.href)) return;
      // Only the origin: a path, query, or fragment may carry a private link.
      hint = document.createElement("div");
      hint.textContent = url.origin;
      hint.setAttribute("aria-hidden", "true");
      hint.style.cssText =
        'all:initial;position:fixed;left:12px;bottom:12px;z-index:2147483647;pointer-events:none;user-select:none;box-sizing:border-box;max-width:calc(100vw - 24px);overflow-wrap:anywhere;direction:ltr;padding:5px 10px;border-radius:9px;background:rgba(28,28,30,.9);color:#fff;font:12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;box-shadow:0 3px 12px rgba(0,0,0,.15);';
      document.body.appendChild(hint);
      positionHint();
      const { target, download } = anchor;
      observer = new MutationObserver(() => {
        if (
          !anchor.isConnected ||
          anchor.href !== url.href ||
          anchor.target !== target ||
          anchor.download !== download
        )
          dismiss();
      });
      // Observe the path to this link, not every mutation in a busy feed.
      observer.observe(anchor, {
        attributeFilter: ["href", "target", "download"],
      });
      for (let node = anchor.parentElement; node; node = node.parentElement)
        observer.observe(node, { childList: true });
      if (document.head)
        observer.observe(document.head, {
          childList: true,
          subtree: true,
          attributeFilter: ["href"],
        });
    };
    document.addEventListener(
      "pointerover",
      (event) => {
        if (event.pointerType !== "mouse" || event.buttons) return;
        const anchor = event.target?.closest?.("a[href]");
        if (!anchor || anchor.contains(event.relatedTarget)) return;
        dismiss();
        pointerY = event.clientY;
        timer = setTimeout(() => show(anchor), 150);
      },
      true,
    );
    document.addEventListener(
      "pointermove",
      (event) => {
        if (!timer && !hint) return;
        pointerY = event.clientY;
        if (hint) positionHint();
      },
      true,
    );
    document.addEventListener(
      "pointerout",
      (event) => {
        if (!timer && !hint) return;
        if (event.target?.closest?.("a[href]")?.contains(event.relatedTarget))
          return;
        dismiss();
      },
      true,
    );
    for (const name of ["pointerdown", "scroll", "blur", "pagehide", "resize"])
      window.addEventListener(name, dismiss, true);
    document.addEventListener("visibilitychange", dismiss);
  }

  // An internal target="_blank" link clicked with --new-window, waiting for
  // the page's own handlers to have their say.
  let pendingBlankLink = null;
  const openUnhandledBlankLink = (e) => {
    const pending = pendingBlankLink;
    pendingBlankLink = null;
    if (!pending || pending.event !== e || e.defaultPrevented) return;
    if (pending.url) {
      e.preventDefault();
      originalWindowOpen.call(window, pending.url, "_blank");
      return;
    }
    routeLateNewTabLink(e, pending.anchor);
  };

  // A held link got its address during the click and nobody handled it: route
  // it now as the click guard would have at the start. An internal address
  // without --new-window is left to the default action, which follows the
  // link's _self target inside the app.
  const routeLateNewTabLink = (e, anchorElement) => {
    let lateUrl;
    try {
      lateUrl = new URL(anchorElement.href);
    } catch (error) {
      return;
    }
    if (!["http:", "https:"].includes(lateUrl.protocol)) return;
    const absoluteUrl = lateUrl.href;
    if (forceInternalNavigation || window.isAuthLink(absoluteUrl)) {
      e.preventDefault();
      window.location.href = absoluteUrl;
      return;
    }
    if (isInternalUrl(absoluteUrl)) {
      if (window.pakeConfig?.new_window) {
        e.preventDefault();
        originalWindowOpen.call(window, absoluteUrl, "_blank");
      }
      return;
    }
    e.preventDefault();
    handleExternalLink(absoluteUrl);
  };

  // A new-tab link with no address yet. Some pages give the link its address
  // during the click and handle the click themselves: Douyin's episode covers
  // are <a target="_blank"> with no href, their own handler sets the href to
  // "undefined", switches the video and prevents the default. The click guard
  // skipped a link with no address, so it kept its _blank target through the
  // bubble, where Tauri's shell plugin opens whatever address the link has by
  // then, handled or not: the browser came up at douyin.com/undefined on every
  // switch, with or without --new-window (the same user's second report,
  // 2026-11-19; the first fix only held links that had an address when the
  // click began). The target is taken away for the click, and
  // openUnhandledBlankLink routes the link if nobody handled it.
  const holdAddresslessNewTabLink = (e, anchorElement) => {
    const askedFor = anchorElement.target;
    anchorElement.target = "_self";
    pendingBlankLink = { event: e, anchor: anchorElement, url: null };
    setTimeout(() => {
      anchorElement.target = askedFor;
    }, 0);
  };

  // An internal link that asks for a new tab (target _blank or _new).
  //
  // With --new-window the Rust on_new_window handler opens an in-app window.
  // Without it, leaving the target untouched lets the native webview
  // escalate the click to a system-browser "new window".
  //
  // Many SPAs (e.g. Plane) tag in-app links with target="_blank" but route
  // the click themselves via a React onClick that calls preventDefault +
  // client-side navigation. Forcing a full window.location reload here (and
  // stopping propagation) would defeat that handler and reload the whole app
  // on every click. Instead, retarget the link to "_self" so the webview
  // never opens a browser window, then let the page's own handler run. If
  // nothing intercepts the click, the default _self navigation keeps it
  // inside the app.
  //
  // With --new-window the link is retargeted for this click as well: left
  // as _blank, Tauri's shell plugin, whose own click listener on body opens
  // every target="_blank" link in the system browser without asking whether
  // the page handled the click, sent the link there even after the page had
  // (Douyin's episode list: each switch opened douyin.com/undefined in the
  // browser, a user's report, 2026-11-18). openUnhandledBlankLink, last in
  // the bubble, opens the in-app window when nobody prevented the click.
  const keepInternalNewTabLinkInApp = (e, anchorElement, absoluteUrl) => {
    const askedFor = anchorElement.target;
    anchorElement.target = "_self";
    if (window.pakeConfig?.new_window) {
      pendingBlankLink = { event: e, anchor: anchorElement, url: absoluteUrl };
      setTimeout(() => {
        anchorElement.target = askedFor;
      }, 0);
    }
  };

  // Cmd-click on macOS and Ctrl-click on Windows and Linux open a link in the
  // default browser, the app's own site included, as a browser opens one in
  // a new tab; so does a middle click (a user's request, 2026-11-22). Ctrl on
  // macOS is a secondary click and stays one. A download link keeps
  // downloading, and blob: or data: has no browser to go to.
  const opensInBrowser = (e) =>
    /mac/i.test(getDesktopPlatform()) ? Boolean(e.metaKey) : Boolean(e.ctrlKey);

  const openLinkInBrowser = (e, anchorElement) => {
    if (!anchorElement || !anchorElement.href || anchorElement.download) {
      return false;
    }
    const rawHref = anchorElement.getAttribute("href") || "";
    if (shouldBypassPakeLinkHandling(rawHref)) return false;
    let url;
    try {
      url = new URL(anchorElement.href);
    } catch {
      return false;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    e.preventDefault();
    e.stopImmediatePropagation();
    handleExternalLink(url.href);
    return true;
  };

  const openMiddleClickedLink = (e) => {
    if (e.button !== 1) return;
    if (!e.target || typeof e.target.closest !== "function") return;
    openLinkInBrowser(e, e.target.closest("a"));
  };

  const detectAnchorElementClick = (e) => {
    // Safety check: ensure e.target exists and is an Element with closest method
    if (!e.target || typeof e.target.closest !== "function") {
      return;
    }
    const anchorElement = e.target.closest("a");

    if (anchorElement && nativeDownloadAnchors.has(anchorElement)) return;

    if (opensInBrowser(e) && openLinkInBrowser(e, anchorElement)) return;

    if (
      anchorElement &&
      !anchorElement.href &&
      anchorElement.target === "_blank"
    ) {
      holdAddresslessNewTabLink(e, anchorElement);
      return;
    }

    if (anchorElement && anchorElement.href) {
      const rawHref = anchorElement.getAttribute("href") || "";
      if (shouldBypassPakeLinkHandling(rawHref)) {
        return;
      }

      const target = anchorElement.target;
      let hrefUrl;
      try {
        hrefUrl = new URL(anchorElement.href);
      } catch {
        return;
      }
      if (["mailto:", "tel:"].includes(hrefUrl.protocol)) return;
      const absoluteUrl = hrefUrl.href;
      let filename = anchorElement.download || getFilenameFromUrl(absoluteUrl);

      // Keep OAuth/authentication flows inside the app. Without --new-window,
      // navigate in place so the SSO redirect chain and callback stay in the
      // webview instead of falling through to the system browser.
      if (window.isAuthLink(absoluteUrl)) {
        console.log("[Pake] Handling OAuth navigation in-app:", absoluteUrl);
        e.preventDefault();
        e.stopImmediatePropagation();

        if (window.pakeConfig?.new_window) {
          openAuthNavigation(
            originalWindowOpen,
            absoluteUrl,
            "_blank",
            "width=1200,height=800,scrollbars=yes,resizable=yes",
          );
        } else {
          window.location.href = absoluteUrl;
        }

        return;
      }

      // Handle _blank links: internal links stay in-app, external links open in the system browser
      if (target === "_blank") {
        if (forceInternalNavigation) {
          e.preventDefault();
          e.stopImmediatePropagation();
          window.location.href = absoluteUrl;
          return;
        }

        if (isInternalUrl(absoluteUrl)) {
          keepInternalNewTabLinkInApp(e, anchorElement, absoluteUrl);
          return;
        }

        e.preventDefault();
        e.stopImmediatePropagation();
        handleExternalLink(absoluteUrl);
        return;
      }

      if (target === "_new") {
        if (forceInternalNavigation) {
          e.preventDefault();
          e.stopImmediatePropagation();
          window.location.href = absoluteUrl;
          return;
        }

        // "_new" is one more name for a new tab: a link to the app's own
        // site stays in the app as a _blank one does, instead of leaving
        // for the system browser.
        if (isInternalUrl(absoluteUrl)) {
          keepInternalNewTabLinkInApp(e, anchorElement, absoluteUrl);
          return;
        }

        e.preventDefault();
        handleExternalLink(absoluteUrl);
        return;
      }

      // Process download links.
      if (isDownloadRequired(absoluteUrl, anchorElement, e)) {
        const prompt = downloadPromptEnabled();
        // Let the browser download blob:/data: URLs natively; the Rust
        // on_download handler saves them to the Downloads folder. Routing them
        // through the IPC fails on strict-CSP sites (e.g. Gemini), whose
        // connect-src blocks the IPC origin, and on downloads triggered from a
        // sandboxed iframe where the IPC can't be reached.
        if (isSpecialDownload(absoluteUrl)) {
          if (!prompt) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          void showDownloadPrompt(filename).then((choice) => {
            if (choice === "save-as") {
              void chooseNativeDownloadAs(absoluteUrl, filename);
            } else if (choice === "save") {
              triggerNativeDownload(absoluteUrl, filename);
            }
          });
          return;
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        if (prompt) {
          void showDownloadPrompt(filename).then((choice) => {
            if (!choice) return;
            void downloadFile(absoluteUrl, filename, choice === "save-as");
          });
        } else {
          void downloadFile(absoluteUrl, filename);
        }
        return;
      }

      // Handle regular links: internal URLs allow normal navigation, external links open in the system browser
      if (!target || target === "_self") {
        // Optimization: Allow previewable media to be handled by the app/browser directly
        // This fixes issues where CDN links are treated as external
        if (isPreviewableMedia(absoluteUrl)) {
          return;
        }

        if (!isInternalUrl(absoluteUrl)) {
          if (forceInternalNavigation) {
            return;
          }

          e.preventDefault();
          e.stopImmediatePropagation();
          handleExternalLink(absoluteUrl);
        }
      }
    }
  };

  window.addEventListener("click", (event) =>
    handleProtocolLinkClick(event, handleExternalLink),
  );
  window.addEventListener("click", openUnhandledBlankLink);

  // Capture web links before site popup handlers route them into the app.
  document.addEventListener("click", detectAnchorElementClick, true);
  document.addEventListener("auxclick", openMiddleClickedLink, true);

  // Rewrite the window.open function.
  const originalWindowOpen = window.open;
  window.open = function (url, name, specs) {
    url = normalizePopupUrl(url);
    const normalizedUrl = normalizeAnchorHref(url);
    // A two-stage popup needs its own WindowProxy. Returning the main window
    // makes a later popup.location assignment navigate away from the app.
    if (/^about:blank(?:[?#]|$)/i.test(normalizedUrl)) {
      return originalWindowOpen.call(window, url, name, specs);
    }
    if (normalizedUrl.startsWith("#")) {
      window.location.href = new URL(normalizedUrl, window.location.href).href;
      return window;
    }

    if (shouldBypassPakeLinkHandling(url)) {
      return originalWindowOpen.call(window, url, name, specs);
    }

    // A sized sign-in popup, or a sized popup of the app's own site, answers
    // its opener and closes; it gets a real window on macOS and Windows.
    if (opensSignInPopups() && requestsPopupWindow(name, specs)) {
      let popupUrl = "";
      try {
        popupUrl = new URL(url, window.location.href).href;
      } catch (error) {
        popupUrl = "";
      }
      // WebView2 runs this script in subframes too, where the app's own site
      // is the configured one, not the frame's address.
      const ownSite = topWindow
        ? isInternalUrl(popupUrl)
        : matchesInternalUrl(
            popupUrl,
            window.pakeConfig?.url || window.location.href,
          );
      const authBaseUrl = topWindow
        ? window.location.href
        : window.pakeConfig?.url || window.location.href;
      if (
        /^https?:/i.test(popupUrl) &&
        (window.isAuthPopup(popupUrl, name, authBaseUrl) ||
          (!window.pakeConfig?.new_window && ownSite))
      ) {
        // Straight to its address, as a browser opens it: the native handler
        // builds a sized popup under every setting. Opening it blank first
        // and then sending it there lost the opener on sites that set
        // Cross-Origin-Opener-Policy (X does): WebKit keeps a popup with its
        // opener across that policy only on the popup's first navigation.
        const popup = originalWindowOpen.call(window, popupUrl, name, specs);
        if (popup) return popup;
      }
    }

    // Every other sign-in window.open: no size, noopener, a _self target, a
    // popup the engine refused, and all of them on Linux. macOS and Linux
    // continue in the current window, Windows asks for a native popup first.
    let resolvedOpenUrl = url;
    try {
      resolvedOpenUrl = new URL(
        url,
        window.location.origin + window.location.pathname,
      ).href;
    } catch (error) {
      resolvedOpenUrl = url;
    }
    const openAuthBaseUrl = topWindow
      ? window.location.href
      : window.pakeConfig?.url || window.location.href;
    if (window.isAuthPopup(resolvedOpenUrl, name, openAuthBaseUrl)) {
      try {
        const baseUrl = window.location.origin + window.location.pathname;
        const absoluteUrl = new URL(url, baseUrl).href;
        return openAuthNavigation(originalWindowOpen, absoluteUrl, name, specs);
      } catch (error) {
        return openAuthNavigation(originalWindowOpen, url, name, specs);
      }
    }

    try {
      const baseUrl = window.location.origin + window.location.pathname;
      const hrefUrl = new URL(url, baseUrl);
      const absoluteUrl = hrefUrl.href;

      if (!isInternalUrl(absoluteUrl)) {
        if (forceInternalNavigation) {
          return originalWindowOpen.call(window, absoluteUrl, name, specs);
        }

        handleExternalLink(absoluteUrl);
        return null;
      }

      // With --new-window the native handler opens an in-app window; without it,
      // originalWindowOpen would route the internal target to the system browser
      // and strand SSO callbacks, so navigate in place instead.
      if (!window.pakeConfig?.new_window) {
        window.location.href = absoluteUrl;
        return window;
      }

      return originalWindowOpen.call(window, absoluteUrl, name, specs);
    } catch (error) {
      return originalWindowOpen.call(window, url, name, specs);
    }
  };

  if (topWindow) {
    // The sender is untrusted even when it belongs to this webview. This bridge
    // may only open external links, never navigate the top page or create auth
    // windows on a sandboxed frame's behalf.
    openFrameLink = (url) => {
      if (
        forceInternalNavigation ||
        isInternalUrl(url) ||
        window.isAuthLink(url)
      ) {
        return;
      }
      handleExternalLink(url);
    };
    for (const { source, href } of pendingFrameLinks.splice(0)) {
      routeFrameLink(source, href);
    }

    // Set the default zoom, There are problems with Loop without using try-catch.
    try {
      setDefaultZoom();
    } catch (e) {
      console.log(e);
    }
  }

  // Fix Chinese input method "Enter" on Safari.
  // WebKit flags a keydown the input method consumed with keyCode 229, and the
  // Enter that confirms a candidate arrives after compositionend. keyCode 229
  // is needed here because isComposing can already be false on that keydown.
  // stopPropagation, not preventDefault, so the input method can still commit.
  // Only Enter is held back; other composing keys still reach editors.
  document.addEventListener(
    "keydown",
    (e) => {
      const isImeEnter = e.key === "Enter" && e.keyCode === 229;
      if (isImeEnter || e.key === "Process") e.stopPropagation();
    },
    true,
  );
});

// Bridge the Web Notification + Web Badging APIs to Pake's Rust commands so
// pages running inside the webview can drive the macOS dock badge (and
// taskbar badge on Linux/Windows). Installs synchronously instead of waiting
// for DOMContentLoaded so feature-detection on Notification/setAppBadge
// returns the polyfill before site scripts run.
(function () {
  if (!isTopWindow()) return;
  const invoke = window.__PAKE_NATIVE__?.core?.invoke;
  if (!invoke) return;
  if (typeof EventTarget !== "function" || typeof Event !== "function") return;

  let NotificationEventTarget = EventTarget;
  try {
    new EventTarget();
  } catch (_) {
    // Safari before 14 exposes EventTarget but its constructor throws. A
    // fragment already has native event state and keeps event.target exact.
    NotificationEventTarget = class extends EventTarget {
      constructor() {
        return Object.setPrototypeOf(
          document.createDocumentFragment(),
          new.target.prototype,
        );
      }
    };
  }

  let permVal = "granted";
  // Pages that drive the badge directly via setAppBadge own its lifecycle;
  // notifications-driven counts auto-clear on the next user interaction.
  let pageManagedBadge = false;
  let autoBadgeActive = false;

  const normalizeBadgeCount = (count) => {
    if (typeof count !== "number" || !Number.isFinite(count)) {
      throw new TypeError("Badge count must be a finite number.");
    }
    const normalized = Math.floor(count);
    return normalized > 0 ? Math.min(normalized, 99999) : null;
  };
  const setBadge = (count) => {
    pageManagedBadge = true;
    autoBadgeActive = false;
    return invoke("set_dock_badge", { count }).catch(() => {});
  };
  const clearBadge = () => invoke("clear_dock_badge").catch(() => {});
  const setLabel = (label) => {
    pageManagedBadge = true;
    autoBadgeActive = false;
    return invoke("set_dock_badge_label", { label }).catch(() => {});
  };
  const incrementAutoBadge = () => {
    if (pageManagedBadge) return Promise.resolve();
    autoBadgeActive = true;
    return invoke("increment_dock_badge").catch(() => {});
  };

  // Notification click routing.
  //
  // On macOS the native center reports which notification was clicked and calls
  // __pakeNotificationClick with its exact id (see app/notification.rs).
  // Elsewhere the platform tells us nothing, so we approximate: a window that
  // regains focus shortly after a notification arrived while it was in the
  // background is treated as a click on that notification. The approximation is
  // deliberately narrow -- one shot, time-limited, and cancelled by any in-page
  // interaction -- because it cannot tell a notification click apart from the
  // user switching back by hand.
  const FOCUS_CLICK_WINDOW_MS = 60000;
  const MAX_TRACKED_NOTIFICATIONS = 200;
  const liveNotifications = new Map();
  let notifSeq = 0;
  let pendingFocusClick = null;
  let interactionSeq = 0;

  const withdrawNotification = (id) =>
    invoke("close_notification", { id }).catch((error) => {
      console.warn("[Pake] Failed to withdraw notification:", error);
    });

  const forgetNotification = (id) => {
    liveNotifications.delete(id);
    if (pendingFocusClick?.id === id) pendingFocusClick = null;
  };

  const clickNotification = (id) => {
    const notif = liveNotifications.get(id);
    if (!notif) return;
    pendingFocusClick = null;
    notif.dispatchEvent(new Event("click"));
  };

  window.addEventListener("focus", () => {
    interactionSeq++;
    const pending = pendingFocusClick;
    pendingFocusClick = null;
    if (!pending || Date.now() - pending.at > FOCUS_CLICK_WINDOW_MS) return;
    clickNotification(pending.id);
  });

  const clearAutoBadge = () => {
    interactionSeq++;
    // A real interaction means the user is already reading the page, so a later
    // focus is an app switch rather than a notification click.
    pendingFocusClick = null;
    if (pageManagedBadge || !autoBadgeActive) return;
    autoBadgeActive = false;
    clearBadge();
  };
  document.addEventListener("click", clearAutoBadge, true);
  document.addEventListener("keydown", clearAutoBadge, true);

  // A real EventTarget, not a bare object with an onclick slot: pages commonly
  // register their routing with addEventListener("click"), and the click
  // handler needs event.target to be the notification it fired for.
  class PakeNotification extends NotificationEventTarget {
    constructor(title, options) {
      super();
      const opts = options || {};
      Object.defineProperty(this, "_handlers", {
        value: new Map(),
        enumerable: false,
      });

      this.title = title === undefined ? "" : String(title);
      this.body = opts.body ?? "";
      this.tag = opts.tag ?? "";
      this.data = opts.data ?? null;
      this.dir = opts.dir ?? "auto";
      this.lang = opts.lang ?? "";
      this.silent = opts.silent ?? false;
      this.requireInteraction = opts.requireInteraction ?? false;
      this.timestamp = opts.timestamp ?? Date.now();

      let icon = opts.icon || "";
      if (icon.startsWith("/")) {
        icon = window.location.origin + icon;
      }
      this.icon = icon;

      // Must match the id charset validated in app/notification.rs.
      const id = `pake-${++notifSeq}-${Math.random().toString(36).slice(2, 10)}`;
      Object.defineProperty(this, "_id", { value: id, enumerable: false });

      // A new notification with the same tag replaces the previous one, which
      // must therefore stop being a click target.
      if (this.tag) {
        for (const other of liveNotifications.values()) {
          if (other.tag === this.tag) other.close();
        }
      }
      liveNotifications.set(id, this);
      while (liveNotifications.size > MAX_TRACKED_NOTIFICATIONS) {
        liveNotifications.values().next().value.close();
      }

      const raisedInBackground =
        typeof document.hasFocus === "function" ? !document.hasFocus() : true;
      const raisedAt = Date.now();
      const raisedAfterInteraction = interactionSeq;
      const sequence = notifSeq;
      // Clear the older candidate immediately, rather than when this IPC reply
      // arrives. Replies and native delivery may complete out of order.
      pendingFocusClick = null;

      invoke("send_notification", {
        params: {
          id,
          title: this.title,
          body: this.body,
          icon: this.icon,
          silent: this.silent,
        },
      })
        .then((outcome) => {
          if (liveNotifications.get(id) !== this) {
            // close/replacement may precede native delivery. Withdraw again
            // after its acknowledgement, using this object's unique id.
            return withdrawNotification(id);
          }
          const unread = raisedAfterInteraction === interactionSeq;
          // Another window already raised this exact message, so nothing was
          // shown: no click can arrive, and counting it would multiply the
          // badge by the number of windows.
          if (outcome?.suppressed) {
            forgetNotification(id);
            // The dock badge is shared, and the window that raised the copy
            // counted it. Reading here must still clear it.
            if (unread && !pageManagedBadge) autoBadgeActive = true;
            return undefined;
          }
          if (
            unread &&
            sequence === notifSeq &&
            raisedInBackground &&
            !outcome?.nativeClick
          ) {
            pendingFocusClick = { id, at: raisedAt };
          }
          this.dispatchEvent(new Event("show"));
          if (unread) return incrementAutoBadge();
        })
        .catch(() => {
          if (liveNotifications.get(id) !== this) return;
          forgetNotification(id);
          this.dispatchEvent(new Event("error"));
        });
    }

    close() {
      if (liveNotifications.get(this._id) !== this) return;
      forgetNotification(this._id);
      withdrawNotification(this._id);
      // Notification events are tasks. A synchronous close handler can create
      // another same-tag notification while the constructor is replacing it.
      setTimeout(() => this.dispatchEvent(new Event("close")), 0);
    }
  }

  for (const type of ["click", "close", "show", "error"]) {
    Object.defineProperty(PakeNotification.prototype, `on${type}`, {
      configurable: true,
      enumerable: true,
      get() {
        return this._handlers.get(type) || null;
      },
      set(handler) {
        const previous = this._handlers.get(type);
        if (previous) this.removeEventListener(type, previous);
        if (typeof handler === "function") {
          this._handlers.set(type, handler);
          this.addEventListener(type, handler);
        } else {
          this._handlers.delete(type);
        }
      },
    });
  }

  PakeNotification.requestPermission = (callback) => {
    if (typeof callback === "function") callback(permVal);
    return Promise.resolve(permVal);
  };
  Object.defineProperty(PakeNotification, "permission", {
    enumerable: true,
    configurable: true,
    get: () => permVal,
    set: (v) => {
      permVal = v;
    },
  });

  try {
    Object.defineProperty(window, "Notification", {
      configurable: true,
      writable: true,
      value: PakeNotification,
    });
  } catch (_) {}

  try {
    Object.defineProperty(window, "__pakeNotificationClick", {
      configurable: true,
      writable: true,
      value: clickNotification,
    });
  } catch (_) {}

  // Web Badging API: https://wicg.github.io/badging/
  // setAppBadge() with no argument shows an indicator dot; with a number,
  // shows the count (0 clears). clearAppBadge() removes the badge entirely.
  const setAppBadge = (count) => {
    if (count === undefined) return setLabel("•");
    let normalized;
    try {
      normalized = normalizeBadgeCount(count);
    } catch (error) {
      return Promise.reject(error);
    }
    if (normalized === null) {
      pageManagedBadge = false;
      autoBadgeActive = false;
      return clearBadge();
    }
    return setBadge(normalized);
  };
  const clearAppBadge = () => {
    pageManagedBadge = false;
    autoBadgeActive = false;
    return clearBadge();
  };
  try {
    Object.defineProperty(navigator, "setAppBadge", {
      configurable: true,
      writable: true,
      value: setAppBadge,
    });
    Object.defineProperty(navigator, "clearAppBadge", {
      configurable: true,
      writable: true,
      value: clearAppBadge,
    });
  } catch (_) {}
})();

function setDefaultZoom() {
  let htmlZoom = null;
  try {
    htmlZoom = window.localStorage.getItem("htmlZoom");
  } catch {}
  if (htmlZoom) {
    setZoom(htmlZoom);
  } else if (window.pakeConfig?.zoom && window.pakeConfig.zoom !== 100) {
    setZoom(`${window.pakeConfig.zoom}%`);
  }
}

// Browsers decode the last URL path segment when naming a download. Keep the
// encoded form when decoding fails or yields a path separator, a character
// Windows rejects in file names, or a control/format character.
function decodeFilenameSegment(segment) {
  try {
    const decoded = decodeURIComponent(segment);
    return /[\\/:*?"<>|\p{Cc}\p{Cf}]/u.test(decoded) ? segment : decoded;
  } catch (e) {
    return segment;
  }
}

function getFilenameFromUrl(url) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");

  if (typeof url === "string" && url.startsWith("data:")) {
    // Read only the MIME type: stop at ';' (params) or ',' (data), whichever
    // comes first, so the encoding or payload never leaks into the extension.
    const semicolon = url.indexOf(";");
    const comma = url.indexOf(",");
    let end = url.length;
    if (semicolon !== -1) end = Math.min(end, semicolon);
    if (comma !== -1) end = Math.min(end, comma);
    const mime = url.substring(5, end).toLowerCase();
    if (mime.startsWith("image/")) {
      let ext = mime.substring(6).split("+")[0] || "png";
      if (ext === "jpeg") ext = "jpg";
      return `image-${timestamp}.${ext}`;
    }
    const subtype = mime.includes("/") ? mime.split("/")[1].split("+")[0] : "";
    const dataExtMap = {
      pdf: "pdf",
      zip: "zip",
      csv: "csv",
      json: "json",
      plain: "txt",
      xml: "xml",
      html: "html",
    };
    const mapped = dataExtMap[subtype];
    return mapped ? `download-${timestamp}.${mapped}` : `download-${timestamp}`;
  }

  try {
    const parsedUrl = new URL(url);
    const urlPath = parsedUrl.pathname;
    const rawSegment = decodeFilenameSegment(
      urlPath.substring(urlPath.lastIndexOf("/") + 1),
    ).trim();
    const segment = rawSegment === "." || rawSegment === ".." ? "" : rawSegment;

    if (segment && segment.includes(".") && !segment.startsWith(".")) {
      return segment;
    }

    // Leave extensionless link downloads without a fake .png suffix so the
    // Rust download handler can apply Content-Disposition or Content-Type.
    return segment || `download-${timestamp}`;
  } catch (e) {
    return `download-${timestamp}`;
  }
}
