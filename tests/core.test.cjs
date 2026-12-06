const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const root = path.join(__dirname, "..");
const code = name => fs.readFileSync(path.join(root, name), "utf8");
const fixture = name => fs.readFileSync(path.join(__dirname, "fixtures", name));
const listener = { addListener() {} };
const chrome = {
  runtime: { onInstalled: listener, onMessage: listener },
  storage: { onChanged: listener },
  contextMenus: { onClicked: listener },
  downloads: { onChanged: listener }
};
const offscreen = vm.runInNewContext(code("offscreen.js") + "\n({ readImageBlob, isAnimatedImage });",
  { chrome, Blob, Uint8Array, DataView, Set, String });
const background = vm.runInNewContext(code("background.js") + "\n({ makeFilename, extensionFromUrl });",
  { chrome, URL });

test("static PNG and actual animation chunks differ", async () => {
  assert.equal(await offscreen.isAnimatedImage(new Blob([fixture("still.png")], { type: "image/png" })), false);
  assert.equal(await offscreen.isAnimatedImage(new Blob([fixture("animated.png")], { type: "image/png" })), true);
  assert.equal(await offscreen.isAnimatedImage(new Blob([fixture("animated.webp")], { type: "image/webp" })), true);
  assert.equal(await offscreen.isAnimatedImage(new Blob([fixture("animated.gif")], { type: "image/gif" })), true);
});

test("anonymous response conversion has a bounded, typed input", async () => {
  const blob = await offscreen.readImageBlob(new Response(fixture("still.png"), {
    headers: { "content-type": "Image/PNG; charset=binary" }
  }));
  assert.equal(blob.type, "image/png");
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), fixture("still.png"));
  await assert.rejects(offscreen.readImageBlob(new Response("text")), /не изображение/);
  const large = new Response("x", { headers: { "content-type": "image/png", "content-length": 26 * 1024 * 1024 } });
  await assert.rejects(offscreen.readImageBlob(large), /25 МиБ/);
  assert.equal(large.bodyUsed, true);
});

test("safe filenames keep the correct extension and omit location/query", () => {
  assert.equal(background.makeFilename("https://example.test/one/foto%3F.jpg?token=3", "webp"), "foto_.webp");
  assert.equal(background.makeFilename("https://example.test/CON.png", "png"), "_CON.png");
  assert.equal(background.makeFilename("data:image/png;base64,AAAA", "png"), "image.png");
  assert.equal(background.extensionFromUrl("https://example.test/photo.webp?image.png"), "webp");
  assert.equal(background.extensionFromUrl("https://example.test/image?photo.png"), "");
});

test("manifest has only the required categories and packaged PNG icons", () => {
  const manifest = JSON.parse(code("manifest.json"));
  assert.deepEqual(manifest.host_permissions, ["http://*/*", "https://*/*"]);
  assert.deepEqual(manifest.permissions, ["contextMenus", "downloads", "storage", "offscreen"]);
  for (const [size, icon] of Object.entries(manifest.icons)) {
    const png = fs.readFileSync(path.join(root, icon));
    assert.equal(png.readUInt32BE(16), Number(size));
    assert.equal(png.readUInt32BE(20), Number(size));
  }
});
