# Running this project on Replit

The Replit development preview runs the local HTTP API and browser interface. It does not publish a release or change the settings used by the existing websites.

## Start the development preview

Use the **Start application** workflow in Replit. It runs:

```sh
HOST=0.0.0.0 PORT=5000 npm run http-api
```

Open the preview to use the rules browser. The API is also available at `/v1`, and `/healthz` reports whether the local server is ready.

This project requires Node.js 22 or newer. The Replit development runtime is set to Node.js 22; website deployment settings are not changed here.
