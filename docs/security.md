---
title: Security
description: Password protection, folder shares, network exposure, and the limits to consider when hosting Foldergram.
---

# Security

Foldergram is built for local-first, self-hosted browsing. The optional [Immich integration](./immich.md) uses an encrypted API credential and a server-side media proxy; remote cache access remains subject to authentication, membership, source visibility and share grants.
You can enable password protection for a homelab or LAN installation. The
access controls below apply to the library, generated media, and shared folders.

## What Foldergram assumes

- you run it on your own machine or behind a trusted local-network or reverse-proxy setup
- the app is not exposed directly to the public internet without additional protection
- the built-in auth story is a small role-based password gate, not a multi-user account system
- processes and accounts with write access to the configured gallery, thumbnail,
  and preview roots are trusted not to replace directories while Foldergram is
  performing a delete or recovery operation

## Password protection

Foldergram can optionally protect the library from the Settings page or initialize an admin password before startup with `INITIAL_ADMIN_PASSWORD` or the Docker-secret-friendly `INITIAL_ADMIN_PASSWORD_FILE`. The two options are mutually exclusive. Existing credentials are never overwritten by a startup secret. Invalid credentials or secret loading failures prevent the server from listening. Removing the variable after initialization does not remove protection. While configured, it blocks disabling protection from Settings; remove it and restart first. See [Configuration](./configuration.md#access-protection-configuration) for examples.

Foldergram protects the library with:

- an `admin` password for full access
- an optional separate `viewer` password for browse-only access
- an optional `public` viewer mode for anonymous browsing with local favorites

When enabled:

- Foldergram stores one-way password hashes, salts, and session metadata in SQLite `app_settings`
- the browser unlocks access with a signed `HttpOnly` session cookie
- the session payload carries the current role (`admin` or `viewer`)
- `/api` routes require that session, except for `GET /api/health`, `GET /api/auth/status`, `POST /api/auth/login`, `POST /api/auth/unlock-admin`, `POST /api/auth/logout`, and the scoped `/api/share/...` routes
- generated media under `/thumbnails` and `/previews` also require that session unless public viewer mode is enabled
- in `viewer_access_mode=public`, safe read routes and generated media can be browsed anonymously
- anonymous public JSON payloads omit local media paths, post source paths, and EXIF metadata, including nested carousel items
- anonymous public favorites stay in the browser and never write into SQLite likes
- authenticated JSON API responses are marked `Cache-Control: no-store` and `Vary: Cookie`
- protected thumbnails and previews use private browser caching with `Vary: Cookie`; folder-share media always uses `private, no-store`
- original media uses `Cache-Control: private, no-cache` with `Vary: Cookie` so browsers can revalidate and seek without making a mutable original shared-cacheable
- when password protection is disabled, original media uses `public, no-cache` and generated derivatives may use public caching
- the production service worker skips protected thumbnails, previews, and API playback requests
- admin-only routes reject `viewer` and `anonymous` sessions with `403` or `401` depending on auth state

Changing either stored password or the viewer-access mode rotates the session
version, which invalidates older sessions. Disabling password protection clears
the stored auth settings.

## Folder shares

Folder shares are narrower than viewer sessions. They grant read-only access to
one folder through `/share/:slug` and do not unlock Home, feed search, Reels,
Places, Likes, Collections, Trash, Settings, scans, rebuilds, caption editing, cover
editing, delete actions, or the library's original-file download route.

Shared visitors can read post captions. Shared post responses omit local
filesystem paths, EXIF and location metadata, and library-wide original URLs.

Admins can create:

- expiring folder links
- unlimited folder links that can still be revoked
- reusable per-folder passwords

Share links and folder passwords are independent grants rather than layers of
the same grant. Visitors with an active link do not also need the folder
password. Revoking a link invalidates that link and its session, but visitors
who know the reusable folder password can still create a password session. To
remove both access paths, revoke the applicable links and change or remove the
folder password.

For share links:

- the raw token is generated once and returned only in the creation response
- the share URL places the raw token in the URL fragment as `#token=...`
- SQLite stores only a SHA-256 token hash plus a short token prefix
- expired and revoked links stop creating or validating share sessions

After a visitor unlocks a share, Foldergram sets a separate signed `HttpOnly`
cookie named `foldergram_share_session`. That cookie is not an admin or viewer
session. The server re-checks the underlying link or folder-password version
before granting folder access, so revoking a link, expiring a link, changing a
folder password, or removing a folder password invalidates older share grants.

Shared media does not use raw `/thumbnails/...` or `/previews/...` URLs in API
payloads. Shared folder payloads point to `/api/share/images/:id/thumbnail` and
`/api/share/images/:id/preview`, and those routes check that the request has a
grant for the image's folder before serving or lazily generating the derivative.

Older videos can use `/api/originals/:id` during normal browsing. A folder
share can serve its own generated preview for the same video.

For streaming videos, a folder share uses its own playback URL. It can serve a
compatible original for playback or convert the video into short sections.
Foldergram checks the folder grant on each request, including requests for
cached video. Playback responses use `private, no-store` with `Vary: Cookie`.
Public viewer and demo modes can open and release playback sessions for videos
they're allowed to watch. Preview cleanup requires admin access.

## Download button visibility

**Show download buttons** in **Settings → General Settings** is a presentation
preference, enabled by default. Turning it off hides download buttons in the
Home feed, post viewer, Reels, and stories. It does not revoke original-file
access, block `GET /api/originals/:id?download=1`, hide **Open original file**,
or prevent copying media that the browser can display or play.

The preference can only be changed by an admin (or while password protection is
disabled). Existing authentication, source restrictions, and folder-share grants
continue to control media access. Do not use this setting as protection against
downloading or as a reason to expose sensitive originals.

## Mutation protection

All mutating API routes pass through `requireTrustedMutationRequest`.

That middleware does two things:

1. Requires `x-foldergram-intent: 1`
2. Validates `Origin` or `Referer` against the allowed app origins when those headers are present

Allowed hostnames are:

- `localhost`
- `127.0.0.1`
- `::1`

Allowed ports are:

- `DEV_SERVER_PORT` and the reserved `DEV_CLIENT_PORT` through `DEV_CLIENT_PORT + 3` range in development or test
- `SERVER_PORT` in production, with loopback origins or the exact host that served the app accepted for browser mutations
- explicit extra origins can be allowed through `CSRF_TRUSTED_ORIGINS`

## What this protects against

With password protection enabled, this design helps reduce opportunistic
browsing of the library from other machines on the same network.

Separately, the mutation checks help reduce accidental or cross-site
browser-triggered mutations from untrusted origins.

It is especially relevant for:

- feed and folder reads when password protection is enabled
- generated thumbnails and previews when password protection is enabled and public mode is off
- delete actions
- like toggles
- manual rescans
- rebuild operations
- Settings-only auth changes

## Path confinement

Foldergram does not serve arbitrary filesystem paths from the client.

### Original-file serving

`GET /api/originals/:id`:

- looks up the physical media asset by its numeric `images.id`
- resolves its path within the local source it belongs to
- rejects paths outside the source's resolved root and symbolic links beneath that root
- confirms the file still exists

### Scan error reports

Per-run full scan error reports are written under `<DATA_ROOT>/scan-errors/`
when skip mode records supported-media failures.

- report paths are surfaced through admin-only scan details
- viewer-safe scan responses force `error_text` to `null`
- the report directory is kept separate from `/thumbnails` and `/previews`, so those files are not exposed through derivative static serving

### Delete actions

Delete flows resolve target files and directories inside configured roots before
removing them. If a stored path falls outside the expected root, the operation
throws instead of deleting blindly. Permanent deletion of individual posts also rejects symbolic-link
path components, verifies file and parent-directory identities around each
filesystem mutation, and serializes its own scans, rebuilds, lazy derivative
generation, recovery, and deletion work.

This confinement guarantee covers Foldergram's own concurrent operations and
filesystem state present when an operation is validated. It is not a security
boundary against another process or account that can write to those same roots
and deliberately swap a checked directory at the exact moment of a rename or
unlink. Preventing that race requires platform-specific directory-handle-relative
filesystem operations that Foldergram does not currently use. Keep these storage
roots private to the account running Foldergram and pause other filesystem writers
during permanent deletion or recovery.

## Storage availability behavior

On startup, Foldergram checks:

- gallery directory
- thumbnails directory
- previews directory
- database directory

If the database directory cannot be prepared, Foldergram refuses startup
instead of serving a temporary database that could bypass stored password
protection. If the gallery or derivative directories are unavailable, the library
is marked unavailable and the UI receives explicit storage-state information.

A missing SQLite file in a writable directory still creates a fresh database;
keep the database volume persistently mounted and backed up. An unrecoverable
database startup error must be resolved by the operator before the application
can serve requests.

## Rate limiting

Foldergram includes small in-memory rate limiters for:

- authentication attempts
- folder share token and password unlock attempts
- admin mutation routes such as rescan and rebuild operations

These limiters are process-local and intentionally simple. They are useful for
basic abuse reduction, not for hardened distributed deployments.

## Important limitations

Foldergram does **not** currently provide:

- multi-user authentication
- per-user authorization
- TLS termination
- audit logging
- hardened remote deployment defaults
- external identity provider integration
- per-user isolation

## Practical advice

Use Foldergram like a local app:

- use strong, different admin and viewer passwords if you expose it on a homelab or LAN
- remember that public viewer mode exposes the library to anyone who can reach the app
- keep it on loopback unless you know exactly how you are proxying and protecting it
- terminate HTTPS upstream if the app is reachable off-box
- remember that on plain HTTP, both the password and session cookie are visible to anyone who can sniff that local network traffic
- do not assume the password layer and mutation checks are a full internet-facing security boundary
- treat delete actions as destructive and permanent

## Reverse proxy deployments

Serving Foldergram directly is the fully supported default. A reverse proxy is
optional, and it must not weaken the app's access checks.

When proxying, keep these rules:

- forward `Range`, `If-Range`, `If-None-Match`, `If-Modified-Since`, `Cookie`, and `Host` to Foldergram
- allow `206` range responses and avoid buffering long video responses when the proxy supports streaming controls
- do not ignore or rewrite `Cache-Control` on protected API or media endpoints
- do not cache API responses by URL alone when cookies, roles, or folder-share grants affect access
- do not alias `/thumbnails` or `/previews` to the generated directories unless the proxy enforces equivalent authorization, such as a correctly configured `auth_request`
- keep original files and streaming requests behind Foldergram's access checks. Keep the HLS cache directory private.
- set `CSRF_TRUSTED_ORIGINS` when the browser-visible origin differs from the upstream host seen by Express

A cache or alias that skips Foldergram's authentication is not a supported
performance optimization no matter how much it reduces load.

## A precise caveat about headers

If a mutating request omits both `Origin` and `Referer`, the middleware still
accepts it as long as `x-foldergram-intent: 1` is present. That is acceptable
for the current local-only model, but it is one reason these checks should not
be described as a full remote-hardening story.
