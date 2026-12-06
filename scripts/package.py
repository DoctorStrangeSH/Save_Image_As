"""Create an installable ZIP from an explicit runtime allowlist."""
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

root = Path(__file__).resolve().parents[1]
manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
assets = [
    "manifest.json", "background.js", "offscreen.js", "offscreen.html",
    "popup.html", "popup.css", "popup.js", *manifest["icons"].values(),
]
out = root / "dist" / f"save-image-as-{manifest['version']}.zip"
out.parent.mkdir(exist_ok=True)
with ZipFile(out, "w", ZIP_DEFLATED) as archive:
    for name in sorted(assets):
        info = ZipInfo(name, (2024, 1, 1, 0, 0, 0))
        archive.writestr(info, (root / name).read_bytes(), compress_type=ZIP_DEFLATED)
with ZipFile(out) as archive:
    assert archive.testzip() is None
print(out.relative_to(root))
