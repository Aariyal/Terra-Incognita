# Terra-Incognita — Dying Rivers Map

An interactive map of 15 major rivers of Bangladesh combining OpenStreetMap river geometries with Sentinel-2 (NDTI turbidity & MNDWI water area) and JRC Global Surface Water (`seasonality`) satellite metrics.

## Quick Start (for Hackathon Organizers & Reviewers)

Pre-recorded dry-season satellite metrics (`river_metrics.json` and `river_cache.json`) are included in the repository so the app runs out of the box with **no API keys required**:

```bash
npm install
npm start
```

Open **http://localhost:3000** in your browser. Click any river (or search in English / বাংলা) to inspect its OpenStreetMap details and dry-season satellite metrics.

## Live Custom-Date Queries (Google Earth Engine)

To run new **Comparison Years** queries live against Google Earth Engine when clicking **Run**, set `GEE_SERVICE_ACCOUNT_JSON` (single-line service account JSON) or `GEE_KEY_FILE` (path to the JSON key file) before starting the server:

```bash
export GEE_SERVICE_ACCOUNT_JSON='{"type":"service_account",...}'
npm start
```

> **Note:** Never commit service account key `.json` files or `.env` files to GitHub. Keep credentials in environment variables or platform secrets.

## Standalone Python Script (Optional)

A Python parity script is available at `tests/satellite_test_data.py` (requires `earthengine-api` and `earthengine authenticate`):

```bash
python tests/satellite_test_data.py --start 2023-01-01 --end 2026-11-30
```
