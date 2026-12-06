const cards = [...document.querySelectorAll(".format-card")];
const quality = document.getElementById("quality");
const qualityValue = document.getElementById("qualityValue");
const savedState = document.getElementById("savedState");
const operationStatus = document.getElementById("operationStatus");
const qualityHint = document.querySelector(".hint");
document.getElementById("version").textContent = chrome.runtime.getManifest().version;
let currentFormat = "webp";
let writeQueue = Promise.resolve();

async function loadSettings() {
  const [settings, local] = await Promise.all([
    chrome.storage.sync.get({ format: "webp", quality: 90 }),
    chrome.storage.local.get({ lastOperation: null })
  ]);
  currentFormat = ["png", "jpg", "webp"].includes(settings.format) ? settings.format : "webp";
  quality.value = Math.max(10, Math.min(100, Number(settings.quality) || 90));
  qualityValue.textContent = `${quality.value}%`;
  updateCards();
  renderOperationStatus(local.lastOperation);
}

function updateCards() {
  cards.forEach(card => {
    const chosen = card.dataset.format === currentFormat;
    card.classList.toggle("selected", chosen);
    card.setAttribute("aria-pressed", String(chosen));
  });
  quality.disabled = currentFormat === "png";
  qualityHint.textContent = quality.disabled ? "PNG сохраняется без потерь; качество не применяется."
    : "Качество влияет на размер файла JPG и WebP.";
}

function renderOperationStatus(operation) {
  if (!operation?.message) {
    operationStatus.hidden = true;
    operationStatus.textContent = "";
    return;
  }
  operationStatus.hidden = false;
  operationStatus.className = `operation-status ${["error", "pending"].includes(operation.type) ? operation.type : "success"}`;
  operationStatus.textContent = operation.message;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.lastOperation) renderOperationStatus(changes.lastOperation.newValue);
});

function saveSettings() {
  const values = { format: currentFormat, quality: Number(quality.value) };
  writeQueue = writeQueue.then(async () => {
    try {
      await chrome.storage.sync.set(values);
      savedState.textContent = "Настройки сохранены";
    } catch (error) {
      console.error(error);
      savedState.textContent = "Не удалось сохранить настройки";
    }
  });
  return writeQueue;
}

cards.forEach(card => card.addEventListener("click", async () => {
  currentFormat = card.dataset.format;
  updateCards();
  await saveSettings();
}));

quality.addEventListener("input", () => {
  qualityValue.textContent = `${quality.value}%`;
});
quality.addEventListener("change", saveSettings);

loadSettings().catch(error => {
  console.error(error);
  savedState.textContent = "Не удалось загрузить настройки";
});
