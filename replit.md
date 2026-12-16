# Running this project on Replit

The Replit development preview runs the local HTTP API and browser interface. It does not publish a release or change the settings used by the existing websites.

## Start the development preview

Use the **Start application** workflow in Replit. It runs:

```sh
HOST=0.0.0.0 PORT=5000 WATCH_RULES=1 npm run http-api
```

Open the preview to use the public Rules Dashboard. Choose **Browse rules** to inspect sourced, dated records. Edits to JSON files under `rules/` reload automatically in the development preview without restarting the workflow. The API is also available at `/v1`, and `/healthz` reports whether the local server is ready.

## Run rule checks locally

After installing the Python dependencies once (`python3 -m pip install -r requirements.txt`), run all four rule validation checks locally with:

```sh
npm run check-rules
```

This checks schema, paths, IDs, quote hashes, dates, worked examples (Python and Node), and the Z3 solver without publishing or deploying anything.

This project requires Node.js 22 or newer. The Replit development runtime is set to Node.js 22; website deployment settings are not changed here.
