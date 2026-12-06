const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

const project = process.env.EXTENSION_DIR || path.resolve(__dirname, "..");
const output = process.env.DEMO_DIR;
const fixtureType = {
  "/still.png": "image/png", "/animated.png": "image/png",
  "/animated.webp": "image/webp", "/animated.gif": "image/gif"
};
const fixture = file => fs.readFile(path.join(__dirname, "fixtures", file));
const staticPng = fixture("still.png");

async function main() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "save-image-as-"));
  const server = http.createServer(async (req, res) => {
    try {
      if (fixtureType[req.url]) {
        assert.equal(req.headers.cookie, undefined, "extension conversion should not send site cookies");
        res.writeHead(200, { "Content-Type": fixtureType[req.url] });
        return res.end(await fixture(req.url.slice(1)));
      }
      if (req.url === "/not-image") return res.end("HTML");
      if (req.url === "/too-large") {
        res.writeHead(200, { "Content-Type": "image/png", "Content-Length": 27 * 1024 * 1024 });
        return res.end();
      }
      if (req.url === "/original") {
        res.writeHead(200, { "Content-Type": "image/png", "Content-Disposition": 'attachment; filename="source-photo.png"' });
        return res.end(await staticPng);
      }
      if (req.url === "/vector.svg") {
        res.writeHead(200, { "Content-Type": "image/svg+xml" });
        return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>');
      }
      res.writeHead(404);
      res.end();
    } catch (error) { res.destroy(error); }
  });
  let context;
  try {
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    context = await chromium.launchPersistentContext(path.join(temp, "profile"), {
      channel: "chromium", headless: true, acceptDownloads: true,
      downloadsPath: path.join(temp, "downloads"),
      args: [`--disable-extensions-except=${project}`, `--load-extension=${project}`],
      viewport: { width: 374, height: 480 }
    });
    let worker = context.serviceWorkers()[0];
    if (!worker) worker = await context.waitForEvent("serviceworker");
    assert.match(worker.url(), /chrome-extension:\/\//);
    const id = new URL(worker.url()).hostname;
    const version = await worker.evaluate(() => chrome.runtime.getManifest().version);
    const page = await context.newPage();
    await page.goto(`chrome-extension://${id}/popup.html`);
    await page.getByText(version, { exact: true }).waitFor();
    if (output) {
      await fs.mkdir(output, { recursive: true });
      await page.locator(".app").screenshot({ path: path.join(output, "popup.png") });
    }
    await page.getByRole("button", { name: /PNG/ }).click();
    assert.equal(await page.locator("#quality").isDisabled(), true);
    assert.equal(await page.getByRole("button", { name: /PNG/ }).getAttribute("aria-pressed"), "true");
    if (output) await page.locator(".app").screenshot({ path: path.join(output, "frame-png.png") });
    await page.getByRole("button", { name: /JPG/ }).click();
    assert.equal(await page.locator("#quality").isEnabled(), true);
    await page.locator("#quality").fill("72");
    await page.locator("#quality").dispatchEvent("change");
    await page.waitForFunction(async () => {
      const storage = await chrome.storage.sync.get(["format", "quality"]);
      return storage.format === "jpg" && storage.quality === 72;
    });
    if (output) {
      await page.locator(".app").screenshot({ path: path.join(output, "frame-jpg.png") });
      await page.getByRole("button", { name: /WebP/ }).click();
      await page.locator(".app").screenshot({ path: path.join(output, "frame-webp.png") });
      await page.getByRole("button", { name: /JPG/ }).click();
    }
    await page.reload();
    await page.waitForFunction(() => document.getElementById("qualityValue").textContent === "72%");
    assert.equal(await page.getByRole("button", { name: /JPG/ }).getAttribute("aria-pressed"), "true");

    const probe = (pathname, format) => worker.evaluate(async ({ url, format }) => {
      await ensureOffscreenDocument();
      const reply = await chrome.runtime.sendMessage({ target: "offscreen", type: "CONVERT_IMAGE", url, format, quality: 0.72 });
      if (!reply.ok) return reply;
      const blob = await (await fetch(reply.objectUrl)).blob();
      const bitmap = await createImageBitmap(blob);
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      const pixel = [...ctx.getImageData(0, 0, 1, 1).data];
      const bytes = [...new Uint8Array(await blob.slice(0, 12).arrayBuffer())];
      const width = bitmap.width, height = bitmap.height;
      bitmap.close();
      await releaseBlob(reply.objectUrl);
      return { type: blob.type, pixel, width, height, bytes };
    }, { url: origin + pathname, format });

    const [png, jpg, webp] = await Promise.all(["png", "jpg", "webp"].map(format => probe("/still.png", format)));
    assert.deepEqual(png.bytes.slice(0, 4), [137, 80, 78, 71]);
    assert.deepEqual(jpg.bytes.slice(0, 2), [255, 216]);
    assert.equal(String.fromCharCode(...webp.bytes.slice(8)), "WEBP");
    for (const [result, mime] of [[png, "image/png"], [jpg, "image/jpeg"], [webp, "image/webp"]]) {
      assert.equal(result.type, mime);
      assert.deepEqual([result.width, result.height], [96, 72]);
    }
    assert.equal(png.pixel[3], 0);
    assert.equal(webp.pixel[3], 0);
    assert.ok(jpg.pixel.every(channel => channel > 245), "JPEG transparency is filled with white");
    for (const name of ["/animated.png", "/animated.webp", "/animated.gif"]) {
      assert.match((await probe(name, "png")).error, /анимированное/);
    }
    assert.match((await probe("/vector.svg", "jpg")).error, /векторный/);
    assert.match((await probe("/not-image", "jpg")).error, /не изображение/);
    assert.match((await probe("/too-large", "png")).error, /25 МиБ/);

    // Check real Chromium Downloads after the service worker dispatch. The
    // headless profile supplies a destination, so this is not a native Save dialog test.
    const completed = await worker.evaluate(async url => {
      await downloadOriginal(url);
      const deadline = Date.now() + 5000;
      do {
        const [item] = await chrome.downloads.search({ url, limit: 1 });
        if (item?.state === "complete") return { state: item.state, filename: item.filename };
        await new Promise(resolve => setTimeout(resolve, 50));
      } while (Date.now() < deadline);
      return null;
    }, origin + "/original");
    assert.equal(completed?.state, "complete");
    // Playwright saves download bytes under a GUID with its default CDP policy.
    // Filename arguments are unit-tested; the native Save dialog stays in the manual matrix.
    assert.ok(completed.filename);
    assert.deepEqual(await fs.readFile(completed.filename), await staticPng);
    await page.getByRole("status").filter({ hasText: "Изображение успешно сохранено." }).waitFor();
    console.log("Chromium: extension loads, popup persists preferences, PNG/JPEG/WebP verified, animated originals protected, original unchanged.");
  } finally {
    await context?.close();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(temp, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
