const MAX_BYTES = 25 * 1024 * 1024;
const MAX_PIXELS = 24_000_000;
const outputFormats = new Set(["png", "jpg", "webp"]);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || message?.target !== "offscreen") return;
  if (message.type === "REVOKE_URL") {
    URL.revokeObjectURL(message.objectUrl);
    return;
  }
  if (message.type !== "CONVERT_IMAGE") return;
  convertImage(message.url, message.format, message.quality)
    .then(objectUrl => sendResponse({ ok: true, objectUrl }))
    .catch(error => sendResponse({ ok: false, error: error.message || "Ошибка конвертации." }));
  return true;
});

async function convertImage(url, format, quality) {
  if (!outputFormats.has(format)) throw new Error("Неизвестный формат сохранения.");
  if (!["http:", "https:", "blob:", "data:"].includes(new URL(url).protocol)) {
    throw new Error("Эта ссылка недоступна расширению.");
  }
  const response = await fetch(url, { credentials: "omit", cache: "no-store" });
  if (!response.ok) throw new Error(`Сайт вернул ошибку HTTP ${response.status}.`);
  const sourceBlob = await readImageBlob(response);
  if (sourceBlob.type === "image/svg+xml" || /\.svg(?:$|[?#])/i.test(url)) {
    throw new Error("SVG — векторный формат. Для него выберите «Оригинальный формат».");
  }
  if (await isAnimatedImage(sourceBlob)) {
    throw new Error("Похоже, это анимированное изображение. Чтобы не потерять анимацию, выберите оригинальный формат.");
  }

  const bitmap = await createImageBitmap(sourceBlob);
  try {
    if (bitmap.width * bitmap.height > MAX_PIXELS) {
      throw new Error("Изображение больше 24 мегапикселей. Сохраните его в оригинальном формате.");
    }
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Не удалось создать холст для конвертации.");

    if (format === "jpg") {
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    context.drawImage(bitmap, 0, 0);

    const mime = format === "jpg" ? "image/jpeg" : `image/${format}`;
    const blob = await canvas.convertToBlob({
      type: mime,
      quality: format === "png" ? undefined : Math.max(0.1, Math.min(1, Number(quality) || 0.9))
    });
    if (blob.type !== mime) {
      throw new Error(`Браузер не поддерживает экспорт в ${format.toUpperCase()}.`);
    }
    return URL.createObjectURL(blob);
  } finally {
    bitmap.close();
  }
}

async function readImageBlob(response) {
  const sizeError = () => new Error("Изображение больше 25 МиБ. Сохраните его в оригинальном формате.");
  const contentType = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!contentType.startsWith("image/")) throw new Error("По этой ссылке находится не изображение.");
  if (Number(response.headers.get("content-length")) > MAX_BYTES) {
    await response.body?.cancel();
    throw sizeError();
  }
  if (!response.body) return new Blob([], { type: contentType });

  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BYTES) {
        await reader.cancel();
        throw sizeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new Blob(chunks, { type: contentType });
}

async function isAnimatedImage(blob) {
  if (blob.type === "image/gif") return true;
  if (!["image/png", "image/apng", "image/webp", "image/avif"].includes(blob.type)) return false;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const marker = at => String.fromCharCode(...bytes.subarray(at, at + 4));

  if (blob.type === "image/png" || blob.type === "image/apng") {
    if (bytes.length < 8 || marker(1) !== "PNG\r") return blob.type === "image/apng";
    for (let at = 8; at + 12 <= bytes.length;) {
      const length = view.getUint32(at);
      if (length > bytes.length - at - 12) break;
      const type = marker(at + 4);
      if (type === "acTL") return true;
      if (type === "IDAT" || type === "IEND") break; // acTL precedes image data.
      at += length + 12;
    }
  } else if (blob.type === "image/webp") {
    if (marker(0) !== "RIFF" || marker(8) !== "WEBP") return false;
    for (let at = 12; at + 8 <= bytes.length;) {
      const type = marker(at);
      const length = view.getUint32(at + 4, true);
      if (length > bytes.length - at - 8) break;
      if (type === "ANIM" || type === "ANMF" || (type === "VP8X" && length && (bytes[at + 8] & 2))) return true;
      at += 8 + length + (length & 1);
    }
  } else if (bytes.length >= 16 && marker(4) === "ftyp") {
    const length = Math.min(view.getUint32(0), bytes.length);
    if (marker(8) === "avis") return true;
    for (let at = 16; at + 4 <= length; at += 4) {
      if (marker(at) === "avis") return true;
    }
  }
  return false;
}
