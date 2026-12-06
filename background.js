const downloadKey = id => `download_${id}`;
const finalizing = new Set();
const formats = new Set(["original", "png", "jpg", "webp"]);
let creatingOffscreen;

chrome.downloads.onChanged.addListener(async delta => {
  if (delta.state?.current === "complete") await finalizeDownload(delta.id, true);
  else if (delta.state?.current === "interrupted" || delta.error) await finalizeDownload(delta.id, false);
});

async function finalizeDownload(downloadId, succeeded) {
  if (finalizing.has(downloadId)) return;
  finalizing.add(downloadId);
  try {
    const key = downloadKey(downloadId);
    const stored = await chrome.storage.session.get(key);
    const record = stored[key];
    if (!record) return;
    await chrome.storage.session.remove(key);
    await setOperationStatus(
      succeeded ? "success" : "error",
      succeeded ? "Изображение успешно сохранено." : "Загрузка прервана. Попробуйте сохранить изображение ещё раз."
    );
    if (record.objectUrl) await releaseBlob(record.objectUrl);
  } finally {
    finalizing.delete(downloadId);
  }
}

async function releaseBlob(objectUrl) {
  try { await chrome.runtime.sendMessage({ target: "offscreen", type: "REVOKE_URL", objectUrl }); } catch {}
}

async function registerDownload(downloadId, objectUrl = null) {
  // Publish pending before onChanged can consume the registered record.
  await setOperationStatus("pending", "Ожидаем завершения сохранения…");
  await chrome.storage.session.set({ [downloadKey(downloadId)]: { objectUrl } });
  const [item] = await chrome.downloads.search({ id: downloadId });
  if (item?.state === "complete") await finalizeDownload(downloadId, true);
  else if (item?.state === "interrupted") await finalizeDownload(downloadId, false);
}

const MENU = {
  original: "save-original",
  png: "save-png",
  jpg: "save-jpg",
  webp: "save-webp",
  default: "save-default"
};

chrome.runtime.onInstalled.addListener(async () => {
  const current = await chrome.storage.sync.get(["format", "quality"]);
  await chrome.storage.sync.set({
    format: current.format || "webp",
    quality: current.quality ?? 90
  });

  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "save-image-as",
      title: "Сохранить изображение как…",
      contexts: ["image"]
    });
    chrome.contextMenus.create({
      id: MENU.default,
      parentId: "save-image-as",
      title: "Сохранить в выбранном формате",
      contexts: ["image"]
    });
    chrome.contextMenus.create({
      id: MENU.original,
      parentId: "save-image-as",
      title: "Оригинальный формат",
      contexts: ["image"]
    });
    chrome.contextMenus.create({
      id: MENU.png,
      parentId: "save-image-as",
      title: "PNG",
      contexts: ["image"]
    });
    chrome.contextMenus.create({
      id: MENU.jpg,
      parentId: "save-image-as",
      title: "JPG",
      contexts: ["image"]
    });
    chrome.contextMenus.create({
      id: MENU.webp,
      parentId: "save-image-as",
      title: "WebP",
      contexts: ["image"]
    });
    updateDefaultMenu();
  });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "sync" && changes.format) updateDefaultMenu();
});

async function updateDefaultMenu() {
  const { format = "webp" } = await chrome.storage.sync.get({ format: "webp" });
  const label = formats.has(format) && format !== "original" ? format.toUpperCase() : "WebP";
  chrome.contextMenus.update(MENU.default, {
    title: `Сохранить в ${label} (по умолчанию)`
  }, () => void chrome.runtime.lastError);
}

chrome.contextMenus.onClicked.addListener(async (info) => {
  if (!info.srcUrl) return;
  let format = Object.keys(MENU).find(key => MENU[key] === info.menuItemId);
  if (!format) return;
  if (format === "default") {
    const settings = await chrome.storage.sync.get({ format: "webp" });
    format = ["png", "jpg", "webp"].includes(settings.format) ? settings.format : "webp";
  }

  try {
    if (!["http:", "https:", "blob:", "data:"].includes(new URL(info.srcUrl).protocol)) {
      throw new Error("Эта ссылка недоступна расширению.");
    }
    if (format === "original") {
      await downloadOriginal(info.srcUrl);
      await chrome.action.setBadgeText({ text: "" });
      return;
    }
    const settings = await chrome.storage.sync.get({ quality: 90 });
    await convertAndDownload(info.srcUrl, format, settings.quality);
    await chrome.action.setBadgeText({ text: "" });
  } catch (error) {
    console.error("Save Image As:", error);
    await chrome.action.setBadgeBackgroundColor({ color: "#d94b4b" });
    await chrome.action.setBadgeText({ text: "!" });
    await setOperationStatus("error", error.message || "Не удалось сохранить изображение.");
  }
});

async function setOperationStatus(type, message) {
  await chrome.storage.local.set({ lastOperation: { type, message, timestamp: Date.now() } });
}

async function downloadOriginal(url) {
  const ext = extensionFromUrl(url);
  const options = { url, saveAs: true, conflictAction: "uniquify" };
  if (/^(png|apng|jpe?g|jfif|webp|gif|avif|svg|bmp|ico|tiff?)$/.test(ext)) {
    options.filename = makeFilename(url, ext);
  }
  // Otherwise let the browser use the response's suggested name or MIME.
  const downloadId = await chrome.downloads.download(options);
  await registerDownload(downloadId);
}

async function convertAndDownload(url, format, quality) {
  await ensureOffscreenDocument();
  const response = await chrome.runtime.sendMessage({
    target: "offscreen",
    type: "CONVERT_IMAGE",
    url,
    format,
    quality: Math.max(10, Math.min(100, Number(quality) || 90)) / 100
  });

  if (!response?.ok) throw new Error(response?.error || "Конвертация не удалась.");
  const filename = makeFilename(url, format === "jpg" ? "jpg" : format);
  try {
    const downloadId = await chrome.downloads.download({
      url: response.objectUrl,
      filename,
      saveAs: true,
      conflictAction: "uniquify"
    });
    await registerDownload(downloadId, response.objectUrl);
  } catch (error) {
    await releaseBlob(response.objectUrl);
    throw error;
  }
}

async function ensureOffscreenDocument() {
  if (creatingOffscreen) return creatingOffscreen;
  creatingOffscreen = (async () => {
    const path = "offscreen.html";
    const url = chrome.runtime.getURL(path);
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [url]
    });
    if (contexts.length) return;
    await chrome.offscreen.createDocument({
      url: path,
      reasons: ["BLOBS"],
      justification: "Преобразование выбранного изображения без отправки на сервер."
    });
  })();
  try { await creatingOffscreen; }
  finally { creatingOffscreen = null; }
}

function extensionFromUrl(url) {
  try {
    const path = new URL(url).pathname;
    return path.match(/\.([a-z0-9]{2,5})$/i)?.[1]?.toLowerCase() || "";
  } catch {
    return "";
  }
}

function makeFilename(url, ext) {
  let name = "image";
  try {
    const source = new URL(url);
    const segment = /^https?:$/.test(source.protocol) ? source.pathname.split("/").filter(Boolean).pop() : "";
    if (segment) name = decodeURIComponent(segment).replace(/\.[^.]+$/, "");
  } catch {}
  name = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, 100).replace(/[. ]+$/g, "").trim() || "image";
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name)) name = "_" + name;
  return `${name}.${ext}`;
}
