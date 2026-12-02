"""Downloads the front-end libraries ONCE into frontend/vendor/ so the
dashboard itself then runs with no internet (map tiles still need internet)."""
import sys
import urllib.request
from pathlib import Path

VENDOR = Path(__file__).resolve().parent.parent / "frontend" / "vendor"
CDN = "https://cdn.jsdelivr.net/npm/"
FILES = {
    "chart.umd.min.js": "chart.js@4.4.1/dist/chart.umd.min.js",
    "hammer.min.js": "hammerjs@2.0.8/hammer.min.js",
    "chartjs-plugin-zoom.min.js": "chartjs-plugin-zoom@2.0.1/dist/chartjs-plugin-zoom.min.js",
    "leaflet.js": "leaflet@1.9.4/dist/leaflet.js",
    "leaflet.css": "leaflet@1.9.4/dist/leaflet.css",
}
VENDOR.mkdir(parents=True, exist_ok=True)
failed = False
for name, path in FILES.items():
    dest = VENDOR / name
    if dest.exists() and dest.stat().st_size > 1000:
        continue
    try:
        print(f"Downloading {name} ...")
        with urllib.request.urlopen(CDN + path, timeout=20) as r:
            dest.write_bytes(r.read())
    except Exception as e:
        failed = True
        print(f"  could not download {name}: {e}")
if failed:
    print("\nWARNING: some libraries are missing. Connect to the internet once and run start_dashboard.bat again.")
    sys.exit(1)
