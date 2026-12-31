# Site to Data URI

A small web app that scans a public HTTP(S) page and tries to package its HTML, stylesheets, classic scripts, images, fonts, icons, and media into one `data:text/html` URI. The generated URI can be copied or downloaded; the processed page can also be saved as a standalone `.html` file.

## Run locally

Requirements: Node.js 22 or newer.

```sh
npm install
npm run dev
```

Open <http://localhost:3000>. Set `PORT` to change the listening port. `npm start` runs the same server. The hosted preview may block outbound connections to some domains; run locally or deploy on a host with outbound HTTPS access to scan those sites.

## What it does

- Downloads a page and follows a small number of HTTP(S) redirects.
- Rewrites external CSS into the page, flattening `@import` rules (including `layer`, `supports`, and media conditions) because browsers ignore `@import` of `data:` URLs. Also inlines classic external scripts, statically resolvable JavaScript module graphs (including string-literal dynamic imports and `new URL("./file", import.meta.url)` assets), images, SVG references, icons, fonts, and supported media as data URIs.
- Saves the packed page as UTF-8 and drops preload, modulepreload, and preconnect hints that would make the copy contact the original site again.
- Optionally attempts to package one level of embedded frames.
- Produces a sandboxed preview, a copyable data URI, a text file with the full URI, and a portable HTML download.
- Reports assets it could not fetch or inline instead of claiming the output is a complete clone.

## Important limits

This is best-effort, not a 95% compatibility guarantee. A data URL has a unique browser origin and cannot inherit the source site's cookies or login state. Sites that depend on API calls, WebSockets, service workers, browser permissions, dynamically fetched content, computed/circular module graphs, or large media may be incomplete or fail. Browser limits on very long address-bar URLs vary; use the `.html` download when a URI is too large.

The scanner uses bounded requests (up to 160 unique assets, 18 MiB of fetched content per conversion, 5 MiB per page/resource, and six concurrent asset requests). It only permits public HTTP(S) hosts on standard ports, rejects private/non-routable IPs and redirects to them, and pins each DNS resolution to the address that passed validation. Browser calls to the convert API must come from the same host. `X-Forwarded-Host` is consulted only when the immediate `Host` is a local proxy address, and only its last value is trusted, so a page on another site cannot spoof it. No scan history is persisted by this app.

For a website or API that you do not own, respect its terms and copyright. This tool is not a way to bypass authentication or paywalls.

## Development checks

```sh
npm test
```
