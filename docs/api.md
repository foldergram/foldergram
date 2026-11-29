---
title: API
description: Backend endpoints, parameters, response shapes, and mutation rules in Foldergram.
---

# API

Use this reference to integrate with Foldergram or work on its client and
server. Request paths are relative to your Foldergram instance, for example
`http://localhost:4141/api/health`. Check the authentication and mutation
requirements below before calling protected routes.

## Base paths

| Base path | Purpose |
| --- | --- |
| `/api` | JSON API |
| `/thumbnails` | Protected thumbnail derivatives, served from cache or generated on demand in lazy mode |
| `/previews` | Protected preview derivatives, served from cache or generated on demand in lazy mode |

## Media cache behavior

- JSON API responses use `Cache-Control: no-store`.
- `/thumbnails/...` and `/previews/...` derivatives use the immutable protected-derivative policy: `private, max-age=604800, immutable` with `Vary: Cookie` when password protection is enabled, or `public, max-age=604800, immutable` when it is disabled.
- Folder-share media, streaming playback URLs, and preview URLs for videos that have switched to streaming use `private, no-store` with `Vary: Cookie`.
- Original media uses a revalidation-friendly policy instead of an immutable lifetime because a file can change without its image ID changing:
  - password protection enabled: `Cache-Control: private, no-cache` with `Vary: Cookie`
  - password protection disabled: `Cache-Control: public, no-cache`
- Original responses still include `ETag`, `Last-Modified`, and `Accept-Ranges`, so browsers can revalidate and seek with bounded range requests.

The revalidation policy applies to `/api/originals/:id` and to legacy `/previews/...` URLs for direct-playback videos still using the older preview policy.

## Authentication and protected routes

Foldergram can optionally require a role-bearing password session.

When password protection is enabled:

- most `/api` routes return `401` until the browser logs in. Public viewer mode allows library reads and the requests to open and close video playback sessions.
- `GET /api/health`, `GET /api/auth/status`, `POST /api/auth/login`, `POST /api/auth/unlock-admin`, and `POST /api/auth/logout` stay reachable without an authenticated session
- scoped `/api/share/...` routes stay reachable so folder-share visitors can unlock and read one shared folder
- `PUT /api/auth/password` is public only when password protection is currently disabled, so the first admin password can be set
- `/thumbnails/...` and `/previews/...` also require the same authenticated session unless public viewer mode is enabled
- authenticated sessions carry `admin` or `viewer` role data
- anonymous public reads use `role: "anonymous"` and `likesMode: "local"`
- anonymous public JSON responses omit local media paths, post source paths, and EXIF metadata at every carousel-item depth; `folderPath` remains available for folder display and `carouselTitle` provides the safe child-folder label used for carousel caption fallback
- admin-only mutations return `403` for viewer sessions

The frontend sends same-origin credentials automatically and uses a signed
cookie-based session.

## Mutation requirements

All mutating API routes are protected by `requireTrustedMutationRequest`.

### Required header

```http
x-foldergram-intent: 1
```

### Local-origin checks

For mutating requests:

- if `Origin` is present, it must be `localhost`, `127.0.0.1`, or `::1`
- in development and test, the origin port must match `DEV_SERVER_PORT` or the reserved dev-client range from `DEV_CLIENT_PORT` through `DEV_CLIENT_PORT + 3`
- in production, loopback origins are allowed and same-host origins are allowed when they match the host serving the app on `SERVER_PORT`
- if `Origin` is absent but `Referer` is present, the same loopback check is applied to the referer origin

The shipped frontend adds `x-foldergram-intent: 1` automatically for `POST`,
`PUT`, `PATCH`, and `DELETE` requests.

## Common error behavior

| Status | When it happens |
| --- | --- |
| `401` | Password protection is enabled and the request is not authenticated. |
| `400` | Validation or request-shape errors surfaced through the Express error handler. |
| `403` | Missing intent header, failed local-origin check, or a viewer session hitting an admin-only route. |
| `404` | Missing folder, post, moment, or original media. |
| `409` | A scan or thumbnail rebuild was requested while the library requires a library-index rebuild after a gallery-root change. |

## Read endpoints

### `GET /api/health`

Returns process-level health plus storage state.

Example shape:

```json
{
  "ok": true,
  "timestamp": "2026-03-16T12:34:56.000Z",
  "storage": {
    "available": true,
    "reason": null,
    "usingInMemoryDatabase": false
  }
}
```

### `GET /api/auth/status`

Returns the current auth state for the browser session.

Example shape:

```json
{
  "enabled": true,
  "authenticated": false,
  "role": "anonymous",
  "accessMode": "public",
  "likesMode": "local",
  "defaultLocale": "zh",
  "capabilities": {
    "canManageLibrary": false,
    "canDeleteMedia": false,
    "canAccessSettings": false,
    "canUseSharedLikes": false,
    "canUseLocalFavorites": true,
    "canUseSharedCollections": false,
    "canUseLocalCollections": true
  }
}
```

Notable field:

| Field | Notes |
| --- | --- |
| `defaultLocale` | Saved app-wide default locale used to localize the auth gate and other pre-auth UI when the browser does not already have its own local override. |

### `GET /api/feed`

Query parameters:

| Param | Type | Default | Notes |
| --- | --- | --- | --- |
| `page` | integer | `1` | Minimum `1`. |
| `limit` | integer | `24` | Minimum `1`, maximum `60`. |
| `mode` | `recent | rediscover | random` | `random` | Home feed mode. |
| `seed` | integer | unset | Optional random seed for `random` mode. |

Response shape:

```json
{
  "mode": "recent",
  "items": [],
  "page": 1,
  "limit": 24,
  "total": 0,
  "hasMore": false
}
```

Notes:

- `items` contain both images and videos.
- `thumbnailUrl` points to `/thumbnails/...`.
- use `videoPlaybackUrl` when present to start [streaming playback](#local-streaming-playback).
- `previewUrl` points to `/previews/...` for generated media. On the older
  preview policy, compatible videos can use `/api/originals/:id` instead.
- videos on the older preview policy can include `videoPlaybackSource` with
  `original` or `preview` to show which one the app uses.
- feed items can include a nullable `caption`.
- feed items representing carousel posts include `carouselTitle`, a display-safe child-folder label that remains available when anonymous-public responses omit `sourcePath`.

### `GET /api/feed/search`

Query parameters:

| Param | Type | Default | Notes |
| --- | --- | --- | --- |
| `q` | string | none | Required search text. |
| `page` | integer | `1` | Minimum `1`. |
| `limit` | integer | `24` | Minimum `1`, maximum `60`. |

Returns the same paginated mixed-media payload shape as `GET /api/feed`.

### `GET /api/reels`

Query parameters:

| Param | Type | Default | Notes |
| --- | --- | --- | --- |
| `page` | integer | `1` | Minimum `1`. |
| `limit` | integer | `24` | Minimum `1`, maximum `60`. The current client helper requests `6` per page. |
| `mode` | `recommended | recent | random` | `recommended` | Reels queue mode. |
| `seed` | integer | unset | Optional seed used to keep `recommended` and `random` queues stable while paging. If omitted, the server uses a UTC-day default seed. When continuing a cursor without a seed, the cursor's seed is reused. Changing the seed starts a new session queue. |
| `lastFolder` | string | unset | Optional recent-navigation hint used by `recommended`. |
| `recentFolders` | comma-separated string | unset | Optional recent-navigation hints used by `recommended`. |
| `cursor` | string | unset | Opaque cursor returned by the previous page as `nextCursor`. When supplied, continue from that cursor and keep `mode`, `seed`, and recommendation hints unchanged. |

Response shape:

```json
{
  "mode": "recommended",
  "items": [],
  "page": 1,
  "limit": 6,
  "total": 0,
  "hasMore": false,
  "nextCursor": null
}
```

Notes:

- `items` contain videos only.
- `nextCursor` is an opaque string when another page is available, otherwise `null`.
- `recommended` uses `lastFolder` and `recentFolders` to bias the queue toward folders you recently opened.
- `recent` ignores recommendation hints and returns newest indexed videos first. Its cursor uses the last `(sortTimestamp, id)` pair, so tied timestamps cannot duplicate or skip rows.
- `random` and `recommended` stay stable across pages when the same `seed` is reused. If no seed is supplied, the UTC-day default changes at midnight, but cursor requests continue with the seed stored in the cursor.
- `total` means the number of visible videos for `recent` and `random`. For `recommended`, `total` describes the bounded session queue, not the entire video library. A new seed rotates the queue so the rest of the library remains discoverable.
- Mode, seed, or recommendation-hint changes invalidate the previous cursor; a stale or malformed cursor returns `400`. `page` remains accepted for compatibility, but cursor-based paging is preferred.

### `GET /api/feed/moments`

Returns the current Home Moments or Highlights definition.

The response can be:

- `moments`
- `highlights`

Response shape:

```json
{
  "railKind": "moments",
  "railTitle": "Moments",
  "railDescription": "Memory capsules shaped by real capture dates from your library.",
  "railSingularLabel": "Moment",
  "items": []
}
```

Each capsule item includes:

- `id`
- `title`
- `subtitle`
- `dateContext`
- `imageCount`
- `coverImage`

Date-driven Moment capsules also include `momentDate`, which carries the
server-selected calendar data the client uses for localization without
rebuilding the date windows locally.

`momentDate` can be:

- `{"type":"on-this-day","date":{"year":2026,"month":5,"day":31}}`
- `{"type":"this-week-previous-years","startDate":{"year":2026,"month":5,"day":24},"endDate":{"year":2026,"month":6,"day":7}}`
- `{"type":"from-last-year","referenceDate":{"year":2025,"month":5,"day":31},"startDate":{"year":2025,"month":4,"day":16},"endDate":{"year":2025,"month":7,"day":15}}`

Highlight capsules omit `momentDate`.

### `GET /api/feed/moments/:id`

Path parameters:

| Param | Type |
| --- | --- |
| `id` | string |

Query parameters:

| Param | Type | Default |
| --- | --- | --- |
| `page` | integer | `1` |
| `limit` | integer | `24` |

Returns `404` with `{"message":"Feed capsule not found"}` when the ID does not
exist in the currently selected set.

The `moment` object in the response uses the same capsule shape as
`GET /api/feed/moments`, including `momentDate` when the active rail is
date-driven Moments.

### `GET /api/folders`

Without directory parameters, returns the legacy `{ "items": [...] }` response
containing every visible normal folder. This compatibility form remains available;
new clients should request a bounded page.

Supplying any of the following parameters selects the paginated directory response:

| Param | Type | Default | Notes |
| --- | --- | --- | --- |
| `page` | integer | `1` | Starts at 1. |
| `limit` | integer | `50` | Between 1 and 200. |
| `q` | string | empty | Up to 160 characters. Case-insensitive search across folder names, parent display names, slugs, breadcrumbs, and source paths. All whitespace-separated terms must match; `%`, `_`, and backslashes are literal characters. |
| `sort` | string | `recent-desc` | `recent-desc`, `images-desc`, `name-asc`, `name-desc`, or `path-asc`. |
| `pathPrefix` | string | absent | Literal, case-sensitive source-path prefix, up to 4,096 characters. Include a trailing `/` when requesting descendants of a folder. |

For example, `/api/folders?page=1&limit=50&q=summer&sort=name-asc` returns:

```json
{
  "items": [],
  "page": 1,
  "limit": 50,
  "total": 0,
  "hasMore": false
}
```

`total` counts all matching folders, including those on later pages. Every sort has
stable path and ID tie-breakers. Pages reflect the current index; a scan or mutation
can move results between pages, so refresh the listing after changes. Empty pages
still return the matching total. Invalid parameters return `400`.

The application loads up to 24 recent folder summaries for Home and sidebar
recommendations. Library and Explore folder searches use independent pages of 50.
Feed and Reels items include `folderAvatarUrl` and `folderHasAvatarStory`, allowing
cards to display folder identity without loading the full directory.

Each item is a folder summary with:

- `id`
- `slug`
- `name`
- `description`
- `folderPath`
- `breadcrumb`
- `imageCount`
- `videoCount`
- `latestImageMtimeMs`
- `hasAvatarStory`
- `avatarImageId`
- `avatarUrl`

### `GET /api/folders/:slug`

Returns one folder summary.

The response uses the same shape as folder items from `GET /api/folders`,
including `hasAvatarStory` so the client can decide whether the folder avatar
should open a story entry point.

Errors:

- `404` with `{"message":"Folder not found"}` if the slug is missing

### `GET /api/folders/:slug/images`

Query parameters:

| Param | Type | Default | Notes |
| --- | --- | --- | --- |
| `page` | integer | `1` | Minimum `1`. |
| `limit` | integer | `24` | Minimum `1`, maximum `60`. |
| `mediaType` | `image | video` | unset | Optional folder filter. |

Response shape:

```json
{
  "folder": {
    "id": 1,
    "slug": "oslo",
    "name": "oslo",
    "description": null,
    "folderPath": "trips/oslo",
    "breadcrumb": "trips",
    "imageCount": 12,
    "videoCount": 3,
    "latestImageMtimeMs": 1700000000000,
    "hasAvatarStory": false,
    "avatarImageId": 42,
    "avatarUrl": "/thumbnails/ab/abcd1234ef567890abcd1234ef567890.webp?v=4"
  },
  "items": [],
  "page": 1,
  "limit": 24,
  "total": 12,
  "hasMore": false
}
```

Errors:

- `404` with `{"message":"Folder not found"}`

Notes:

- results follow the current app-wide default folder image order
- that same order is reused by detail-view previous/next navigation within a folder

## Folder share endpoints

Folder share endpoints are scoped to one folder. They do not create admin or
viewer sessions and do not unlock normal library routes.

### `GET /api/share/folders/:slug/access`

Returns whether a shared folder exists, whether the current request already has
a valid grant, and whether a folder password is available.

Response shape:

```json
{
  "exists": true,
  "granted": false,
  "hasPassword": true,
  "publicAccess": false
}
```

### `GET /api/share/folders/:slug`

Returns the shared folder summary after the request has access to that folder.

Access can come from:

- a valid admin or viewer session
- public viewer mode
- a valid folder-share link session
- a valid folder-password share session

Errors:

- `401` when the share is locked, expired, or revoked
- `404` when the folder does not exist

### `GET /api/share/folders/:slug/images`

Query parameters match `GET /api/folders/:slug/images`.

The response shape contains the shared folder summary and a list of redacted item payloads where media URLs point to grant-checking API endpoints:

- `thumbnailUrl`: `/api/share/images/:id/thumbnail`
- `previewUrl`: `/api/share/images/:id/preview`

Sensitive metadata including local folder paths, relative file paths, and EXIF metadata are omitted.

### `GET /api/share/posts/:postId`

Returns one shared post detail using the canonical `posts.id` namespace after
checking access to that post's folder. Shared folder grids and carousel links
use this route.

Shared detail payloads omit `originalUrl` and local filesystem paths.
`thumbnailUrl` and `previewUrl` point to routes that check the folder grant.
Streaming videos also include `videoPlaybackUrl` under the same share scope.
See [local streaming playback](#local-streaming-playback).

### `GET /api/share/images/:imageId`

Historical compatibility alias. The value is interpreted only as an
`images.id` and resolves through `post_items` to its owning post. Existing
single-image shared links continue to work. New shared links should use
`/api/share/posts/:postId`.

### `GET /api/share/images/:id/thumbnail`

Serves or lazily generates the thumbnail for one physical media asset after
checking its folder grant. The ID is an `images.id`, including for Carousel slides.

### `GET /api/share/images/:id/preview`

Serves or lazily generates the preview for one physical media asset after
checking its folder grant. The ID is an `images.id`, including for Carousel slides.

For videos on the preview policy, this route can create a preview on first
access even when normal browsing uses the original. For streaming videos,
use `videoPlaybackUrl`. An old preview URL can serve a compatible MP4 original
through the share scope, or return `410` and ask the visitor to reload.

### `GET /api/places`

Returns:

```json
{
  "items": []
}
```

Each item is a place detail summary with:

- `id`
- `slug`
- `name`
- `kind`
- `isApproximate`
- `latitude`
- `longitude`
- `cityName`
- `admin1Name`
- `countryName`
- `countryCode`
- `description`
- `postCount`

### `GET /api/places/:slug`

Returns one place detail record using the same shape as a place item from
`GET /api/places`.

Errors:

- `404` with `{"message":"Place not found"}`

### `GET /api/places/:slug/images`

Query parameters:

| Param | Type | Default | Notes |
| --- | --- | --- | --- |
| `page` | integer | `1` | Minimum `1`. |
| `limit` | integer | `24` | Minimum `1`, maximum `60`. |
| `mediaType` | `image | video` | unset | Optional place filter. |

Response shape:

```json
{
  "place": {
    "id": 1,
    "slug": "oslo-norway",
    "name": "Oslo",
    "kind": "city",
    "isApproximate": false,
    "latitude": 59.9139,
    "longitude": 10.7522,
    "cityName": "Oslo",
    "admin1Name": "Oslo",
    "countryName": "Norway",
    "countryCode": "NO",
    "description": null,
    "postCount": 18
  },
  "items": [],
  "page": 1,
  "limit": 24,
  "total": 18,
  "hasMore": false
}
```

Errors:

- `404` with `{"message":"Place not found"}`

### `GET /api/folders/:slug/stories`

Returns the stories payload for one folder.

Response shape:

```json
{
  "railKind": "stories",
  "railTitle": "Stories",
  "railDescription": "Stories and highlights for AnimalPlanet.",
  "railSingularLabel": "Story",
  "hasAvatarStory": true,
  "avatarStoryId": "animalplanet-stories",
  "items": [],
  "highlights": []
}
```

Notes:

- `items` contains the avatar story first when one exists, followed by highlight capsules.
- `highlights` contains only highlight capsules.
- each capsule item includes `id`, `title`, `subtitle`, `dateContext`, `imageCount`, `coverImage`, `presentation`, and `latestActivityTimestamp`
- `presentation` is `avatar` or `highlight`
- `latestActivityTimestamp` is the latest effective media timestamp for that story capsule, exposed so clients can localize story activity labels without parsing the English fallback copy
- `avatarStoryId` can be a synthetic fallback id when the folder has highlight media but no direct avatar-story files

Errors:

- `404` with `{"message":"Folder not found"}`

### `GET /api/folders/:slug/stories/:id`

Path parameters:

| Param | Type |
| --- | --- |
| `slug` | string |
| `id` | string |

Query parameters:

| Param | Type | Default |
| --- | --- | --- |
| `page` | integer | `1` |
| `limit` | integer | `24` |

Response shape:

```json
{
  "railKind": "stories",
  "railTitle": "Stories",
  "railDescription": "Stories and highlights for AnimalPlanet.",
  "railSingularLabel": "Story",
  "story": {
    "id": "animalplanet-stories",
    "title": "AnimalPlanet",
    "subtitle": "AnimalPlanet story set",
    "dateContext": "Today",
    "latestActivityTimestamp": 1774713600000,
    "imageCount": 8,
    "presentation": "avatar",
    "coverImage": {}
  },
  "items": [],
  "page": 1,
  "limit": 24,
  "total": 8,
  "hasMore": false
}
```

Notes:

- the paginated `items` array contains normal feed-item payloads
- the `story` object uses the same capsule shape as `GET /api/folders/:slug/stories`, including `latestActivityTimestamp`
- if the requested avatar story is a fallback capsule, the server returns recent highlight media for that synthetic capsule

Errors:

- `404` with `{"message":"Story capsule not found"}`

### `GET /api/likes`

Returns:

```json
{
  "items": []
}
```

Items are ordered by like timestamp descending.

Notes:

- shared likes are available to `admin` and `viewer` sessions
- anonymous public sessions use browser-local favorites instead of this endpoint

### `GET /api/collections`

Returns:

```json
{
  "items": []
}
```

Each item includes:

- `id`
- `slug`
- `name`
- `isDefault`
- `itemCount`
- `coverImage`
- `previewImages`
- `createdAt`
- `updatedAt`

Notes:

- shared collections are available to `admin` and `viewer` sessions
- anonymous public sessions use browser-local collections instead of this endpoint
- the default saved collection is still represented in API data even though the UI surfaces it as `All Posts`

### `GET /api/collections/:slug/images`

Query parameters:

| Param | Type | Default |
| --- | --- | --- |
| `page` | integer | `1` |
| `limit` | integer | `24` |

Response shape:

```json
{
  "collection": {
    "id": 1,
    "slug": "saved",
    "name": "Saved",
    "isDefault": true,
    "itemCount": 12,
    "coverImage": null,
    "previewImages": [],
    "createdAt": "2026-03-16T12:34:56.000Z",
    "updatedAt": "2026-03-16T12:34:56.000Z"
  },
  "items": [],
  "page": 1,
  "limit": 24,
  "total": 12,
  "hasMore": false
}
```

Errors:

- `404` with `{"message":"Collection not found"}`

### `GET /api/trash/images`

This route is read-only but `admin`-only.

Query parameters:

| Param | Type | Default |
| --- | --- | --- |
| `page` | integer | `1` |
| `limit` | integer | `24` |

Response shape:

```json
{
  "items": [],
  "page": 1,
  "limit": 24,
  "total": 0,
  "hasMore": false
}
```

Each trash item uses the normal feed-item shape plus `trashedAt`.

That shared shape also includes the nullable `caption` field used by feed and
viewer surfaces.

### `GET /api/posts/:id`

Query parameters:

| Param | Type | Notes |
| --- | --- | --- |
| `mediaType` | `image | video` | Optional filter used by the viewer when switching between posts and reels. |

Returns one post detail payload with:

- feed-item fields
- `caption`
- `place` when the post has an assigned place
- `relativePath`
- `mimeType`
- `fileSize`
- `originalUrl`
- `playbackStrategy` for videos when an original MP4 is browser-compatible
- `nextPostId`
- `previousPostId`
- `nextImageId`
- `previousImageId`

`nextPostId` and `previousPostId` are the canonical post-navigation fields.
They are resolved within the same folder, the same active `mediaType` filter
when one is supplied, and the current default folder image order from Settings.
`nextImageId` and `previousImageId` are compatibility aliases with the same
values.

### `GET /api/posts/:id/collections`

Returns shared collection membership for one post.

Response shape:

```json
{
  "imageId": 42,
  "isSaved": true,
  "items": []
}
```

Each `items` entry uses the collection summary shape plus `containsImage`.

Errors:

- `404` with `{"message":"Post not found"}`

Detail media rules:

- if `IMAGE_DETAIL_SOURCE=original` and the item is an image, `previewUrl` points to `/api/originals/:id`
- streaming videos include `videoPlaybackUrl`. Use it to start playback.
- on the older preview policy, `previewUrl` points to `/api/originals/:id` for
  videos that can play directly and `/previews/...` for videos that need a preview.
- `playbackStrategy: "original"` reports original-playback compatibility
- `videoPlaybackSource` reports the selected ordinary video source. When it is
  `original`, the client does not show an HD switch that would toggle between
  the same source. Larger compatible videos with `videoPlaybackSource: "preview"`
  keep preview/HD switching.

Errors:

- `404` with `{"message":"Post not found"}`

### `GET /api/originals/:id`

Serves the original file from disk by image ID only.

Query parameters:

| Param | Type | Default | Notes |
| --- | --- | --- | --- |
| `download` | `1` | unset | When set to `1`, the server responds with an attachment using the indexed original filename. |

Rules:

- the indexed path must still exist
- the resolved path must stay within `GALLERY_ROOT`
- deleted posts do not resolve
- original delivery is unavailable while library storage is unavailable or a library rebuild is required
- without `download=1`, the route streams the original inline/open behavior
- with `download=1`, the route serves the same file as a download attachment
- responses use the original-media cache policy described above; downloads keep the same policy and never become shared-cacheable when password protection is enabled
- inline delivery supports `HEAD` and byte ranges; valid single ranges return `206`
- conditional requests with `If-None-Match` or `If-Modified-Since` return `304` when the file has not changed
- `ETag`, `Last-Modified`, and `Accept-Ranges` are preserved by the underlying file response

Previously issued `/previews/...mp4` URLs for qualifying direct-playback videos
use the same original-file availability checks, cache policy, conditional
request handling, and range behavior in both eager and lazy modes.

Errors:

- `404` with `{"message":"Original media not found"}`
- `416` with `Content-Range: bytes */<file-size>` when no requested byte range is satisfiable

### `GET /api/status`

Returns viewer-safe operational state for the shell.

When access protection is enabled:

- `admin` and `viewer` sessions can always read it
- anonymous visitors can also read it when `viewer_access_mode=public`

Notable fields:

| Field | Notes |
| --- | --- |
| `folders` | Active indexed folders. |
| `indexedImages` | Historical alias for `indexedPosts`, including single-video and Carousel posts. |
| `indexedPosts` | Active visible posts. Each Carousel counts as one post. |
| `indexedMediaAssets` | Active visible physical media assets, including every Carousel item. |
| `indexedCarousels` | Active visible Carousel posts. |
| `indexedVideos` | Active visible single-video posts. Videos inside multi-item Carousels are excluded. |
| `scan` | Viewer-safe live scan progress snapshot. It uses the same shape as `GET /api/scan-progress`, with `currentFolder` and `currentFile` redacted and `lastCompletedScan.error_text` forced to `null`. Scan-report paths never appear here. |
| `storage` | Availability with a generic unavailable message only. |
| `libraryIndex` | Rebuild requirement plus ignored root-media count. Gallery-root paths are omitted. |
| `preferences.defaultLocale` | Saved app-wide default locale when configured. Browsers can still keep their own local override. |
| `preferences.defaultHomeFeedMode` | Current app-wide default home feed mode. |
| `preferences.defaultReelsFeedMode` | Current app-wide default reels mode used when `/reels` opens. |
| `preferences.defaultFolderImageOrder` | Current app-wide default order used for folder grids and folder detail navigation. |
| `preferences.treatStoriesAsFolders` | Whether folders literally named `stories` are treated as ordinary app folders instead of reserved story sources. |
| `preferences.treatCarouselsAsFolders` | Whether folders literally named `carousels` are treated as ordinary app folders instead of reserved carousel sources. |
| `preferences.allowDownloads` | Whether the app shows original-file download buttons. Defaults to `true`; this is not an original-file access control. |
| `storiesMigration` | Migration hint with `hasLegacyStoriesCandidates` and `decisionPending`. |
| `carouselsMigration` | Carousel migration state with `hasLegacyCarouselsCandidates`, `decisionPending`, and `reconciliationPending`. The last field remains true until a successful full scan applies the saved Carousel folder mode. |

### `GET /api/scan-progress`

Returns the standalone viewer-safe scan payload used for lightweight polling.

Access rules match `GET /api/status`:

- `admin` and `viewer` sessions can read it when access protection is enabled
- anonymous visitors can also read it when `viewer_access_mode=public`

Notable fields:

| Field | Notes |
| --- | --- |
| `isScanning` | True for active local work, including pausing, paused, and cancelling. |
| `phase` | `idle`, `migration`, `discovery`, or `derivatives`. |
| `operation.state` | Lifecycle state for the active or most recent operation in this server process. |
| `scanReason` | Current trigger such as startup, manual rescan, index rebuild, or thumbnail rebuild. |
| `currentPhaseMessage` | Short phase summary for the UI. |
| `currentOperation` | Current action label such as derivative repair, derivative move, metadata discovery, or derivative generation. |
| `migrationTotalRows` / `processedMigrationRows` | Progress through legacy derivative migration checks. |
| `migratedDerivativeFiles` / `repairedDerivativeFiles` / `missingDerivativeFiles` / `backfilledAssetKeys` | Migration counters for moved, repaired, missing, and backfilled assets. |
| `discoveredFolders` / `processedFolders` | Folder discovery counters. |
| `discoveredImages` / `processedImages` | Indexed-post discovery counters. |
| `queuedDerivativeJobs` / `processedDerivativeJobs` | Derivative job counters once the queue is known. |
| `generatedThumbnails` / `generatedPreviews` | Completed derivative outputs in the current run. |
| `currentFolder` / `currentFile` | Always `null` in this viewer-safe route. |
| `lastCompletedScan` | Latest completed scan summary with `error_text` forced to `null`. Runs can be `completed`, `completed_with_errors`, `failed`, `skipped_unavailable`, or `cancelled`. |

Notes:

- discovery remains open-ended while folders and media are still being found, so clients should treat that phase as indeterminate even though the counters continue to advance
- migration and derivative phases expose determinate totals once the work queue is known

### `GET /api/admin/scan-progress`

Returns the admin-detailed live scan payload.

This route is read-only but `admin`-only.

It uses the same overall shape as `GET /api/scan-progress`, with the following differences:

- `currentFile` and `currentFolder` are populated when the active operation can identify a source path
- `operation.id` identifies a local operation across its source runs, and `operation.controls` lists its currently available actions
- `recentIssues` returns unacknowledged runs from the ten most recent failed, unavailable, or error-bearing runs
- `lastCompletedScan` is the full terminal scan record, including `error_text`
- when a run finishes as `completed_with_errors`, `error_text` contains a short sample plus the full report path under `<DATA_ROOT>/scan-errors/`

### `POST /api/admin/scan-issues/acknowledge`

Requires admin access and the mutation intent header. Send one to ten displayed
scan identities as `{ "results": [{ "id": 2, "started_at": "2026-10-04T03:04:00.000Z", "finished_at": "2026-10-04T03:05:00.000Z" }] }`.

Returns `{ "ok": true }` after saving acknowledgements in the existing SQLite
`app_settings` table. Repeated requests are safe. Only matching terminal issue
records are acknowledged; stale identities, successful scans, and running scans
are ignored. Scan history remains intact, and a new failure still needs its own
acknowledgement. Subsequent admin scan-progress and stats responses omit the
acknowledged records from `recentIssues` for every browser and device.

### `GET /api/admin/stats`

Returns the full admin operational payload.

This route is read-only but `admin`-only. It extends `GET /api/status` with the
additional fields below and uses the same admin-detailed `scan` payload as
`GET /api/admin/scan-progress`:

| Field | Notes |
| --- | --- |
| `deletedImages` | Soft-deleted post count. |
| `thumbnailCount` | Count of indexed media-asset rows that store a non-empty thumbnail target. Independent of physical file existence. |
| `previewCount` | Count of indexed media-asset rows that store a non-empty preview target. Independent of physical file existence. |
| `videoDeliveryMode` | Configured playback mode for new local videos. Either `streaming` or `previews`. |
| `storage.usingInMemoryDatabase` | Whether SQLite had to fall back to in-memory mode. |
| `libraryIndex.currentGalleryRoot` | Current configured gallery root. |
| `libraryIndex.previousGalleryRoot` | Prior configured gallery root when the root changed. |
| `libraryIndex.lastSuccessfulGalleryRoot` | Gallery root from the last completed successful scan. |
| `libraryIndex.legacyDerivativeMigrationPending` | Whether older mirrored derivatives still need a manual migration scan. |
| `libraryIndex.pendingDerivativeMigrationRows` | Count of indexed rows still pending legacy derivative migration checks. |
| `excludedFolders` | Env-backed, custom, and effective exclusion rules. |
| `deletionRecovery` | Failed permanent-deletion recovery count and admin-safe journal details. A failed journal remains quarantined and does not stop the server or scans. |
| `lastScan` | Last completed scan run. |

`thumbnailCount` and `previewCount` are computed directly from the library
index rather than by walking derivative directories, so requests stay fast on
large libraries. The values count indexed media-asset rows with stored
derivative targets, not posts: a single carousel post with three media members
can contribute three rows to each count. Soft-deleted rows remain counted while
their indexed targets stay stored; a rescan or physical derivative cleanup does
not necessarily lower these values. The counts do not verify file existence, so
missing or orphaned derivative files are not reflected. Use
`POST /api/admin/rescan` to reconcile derivative state.

The same `preferences.treatStoriesAsFolders` and `storiesMigration` fields from
`GET /api/status` are also present here.

### `GET /api/admin/places/status`

This route is read-only but `admin`-only.

Response shape:

```json
{
  "prepared": false,
  "databasePath": "/path/to/geonames.sqlite",
  "metadata": null
}
```

When prepared, `metadata` includes `source`, `sourceUrl`, `importedAt`, and
`rowCount`.

## Local streaming playback

Use the `videoPlaybackUrl` from the video item. The ID is the media file's
`images.id`, including for carousel slides. The URL is
`/api/videos/:id/playback` for the library or `/api/share/images/:id/playback`
for a folder share.

1. Send `GET` to the playback URL. The response includes `duration` in seconds,
   `width`, `height`, `bitrate`, and `original`. When Foldergram can offer the
   original, `original` contains `url` and `type`. Otherwise it is `null`.
2. If the original needs conversion, send `POST` to the playback URL plus
   `/sessions` with `{ "at": 0, "profile": "standard" }`. Set `at` to the
   position in seconds. Use `profile: "low"` for lower resolution. The default
   profile is `standard`.
3. Play the playlist at the returned `url`. The response also gives its MIME
   `type`, `profile`, `releaseUrl`, and three values in seconds. `duration`
   is the full video length, `offset` is where this section starts in the full
   video, and `window` is the length of this section. Use the returned
   values when resuming because a cached opening can be shorter than a normal
   section.
4. Send `POST` to `releaseUrl` when you leave the video. It returns `204`.
   Foldergram can stop conversion when nobody is watching and keep a finished
   opening in the cache.

To prepare the next video in advance, send `{ "at": 0, "warmup": true }` to the
same session endpoint. Foldergram uses the standard profile and returns
`{ "warmed": true }` when the first three seconds or an existing full section
are ready. This response gives you no playback URL. Open a normal session when
the user starts playing. `warmupAvailable` in the metadata is a hint about
spare capacity. Foldergram checks it again when deciding whether to start work.

Every playback request checks access, even if the video is already cached.
Session and release requests require `x-foldergram-intent: 1` and the normal
origin checks. Public viewers and public demos can use these requests for
playback. Folder-share sessions still require a valid grant.

| Status | Meaning |
| --- | --- |
| `422` | Foldergram could not convert the video. |
| `429` | Too many session requests. |
| `503` | Conversion is busy or temporarily unavailable. |
| `507` | The cache cannot hold the conversion right now. |

## Mutating endpoints

### `POST /api/auth/login`

Body:

```json
{
  "password": "your-admin-or-viewer-password"
}
```

Success:

```json
{
  "ok": true,
  "auth": {
    "enabled": true,
    "authenticated": true,
    "role": "viewer",
    "accessMode": "password",
    "likesMode": "shared",
    "capabilities": {
      "canManageLibrary": false,
      "canDeleteMedia": false,
      "canAccessSettings": false,
      "canUseSharedLikes": true,
      "canUseLocalFavorites": false,
      "canUseSharedCollections": true,
      "canUseLocalCollections": false
    }
  }
}
```

Errors:

- `400` if password protection is not enabled
- `401` if the password is incorrect
- `403` when trust requirements are missing

### `POST /api/auth/unlock-admin`

Elevates the current browser into an admin session by verifying the admin
password.

This route stays reachable without an existing authenticated session so it can
be used from viewer mode and public mode.

Body:

```json
{
  "password": "your-admin-password"
}
```

Success:

```json
{
  "ok": true,
  "auth": {
    "enabled": true,
    "authenticated": true,
    "role": "admin",
    "accessMode": "public",
    "likesMode": "shared",
    "capabilities": {
      "canManageLibrary": true,
      "canDeleteMedia": true,
      "canAccessSettings": true,
      "canUseSharedLikes": true,
      "canUseLocalFavorites": false,
      "canUseSharedCollections": true,
      "canUseLocalCollections": false
    }
  }
}
```

Errors:

- `400` if password protection is not enabled
- `401` if the admin password is incorrect
- `403` when trust requirements are missing

### `POST /api/auth/logout`

Clears the current browser session cookie.

Success:

```json
{
  "ok": true,
  "auth": {
    "enabled": true,
    "authenticated": false
  }
}
```

### `PUT /api/auth/password`

Sets or changes the admin password.

Body when protection is disabled:

```json
{
  "password": "new-password"
}
```

Body when protection is already enabled:

```json
{
  "currentPassword": "old-password",
  "password": "new-password"
}
```

Notes:

- password minimum length is `8`
- `viewer` sessions receive `403`
- changing the password invalidates older sessions

### `DELETE /api/auth/password`

Disables password protection entirely.

Body:

```json
{
  "currentPassword": "current-password"
}
```

Errors:

- `400` if protection is already disabled
- `401` if the password is incorrect
- `403` if the current session is not `admin`

### `PUT /api/auth/viewer-access`

Configures viewer access mode.

Body for admin-only access:

```json
{
  "mode": "off"
}
```

Body for password-protected viewer access:

```json
{
  "mode": "password",
  "viewerPassword": "viewer-password"
}
```

Notes:

- `viewerPassword` is required when `mode=password`
- viewer and admin passwords must differ
- changing viewer access invalidates older sessions
- `mode=public` enables anonymous browsing immediately
- anonymous public sessions use local browser favorites and collections instead of shared `/api/likes` and `/api/collections`

### `PUT /api/admin/settings/allow-downloads`

Sets the app-wide visibility of original-file download buttons. Requires admin
access and the mutation intent header; public demo mode rejects updates.

Body:

```json
{
  "allowDownloads": false
}
```

`allowDownloads` must be a boolean. Success returns `200 OK` with the updated
admin stats payload, including `preferences.allowDownloads`. The default is
`true`, and the value persists in SQLite as `library.allow_downloads`. No scan
or restart is needed.

This preference only hides buttons. It does not change original-file delivery
(including `download=1`), viewing, playback, source restrictions, or folder-share
permissions. Both `/api/status` and `/api/admin/stats` include the saved value.

### `PUT /api/admin/settings/home-feed-default`

Sets the default mode used when Home opens.

Body:

```json
{
  "defaultMode": "recent"
}
```

Allowed values:

- `recent`
- `rediscover`
- `random`

Success:

```json
{
  "defaultMode": "recent"
}
```

### `PUT /api/admin/settings/app-locale`

Sets the saved app-wide default language used by browsers that do not already
have their own local override.

Body:

```json
{
  "defaultLocale": "zh"
}
```

Allowed values:

- `en`
- `es`
- `zh`
- `de`

Success:

```json
{
  "defaultLocale": "zh"
}
```

### `PUT /api/admin/settings/reels-feed-default`

Sets the app-wide default mode used when `/reels` opens.

Body:

```json
{
  "defaultMode": "recommended"
}
```

Allowed values:

- `recommended`
- `recent`
- `random`

Success:

```json
{
  "defaultMode": "recommended"
}
```

### `PUT /api/admin/settings/folder-image-order-default`

Sets the app-wide default order used by App Folder grids and folder-scoped
previous/next post navigation.

Body:

```json
{
  "defaultOrder": "newest"
}
```

Allowed values:

- `newest`
- `oldest`

Success:

```json
{
  "defaultOrder": "newest"
}
```

### `PUT /api/admin/settings/nested-folder-title-format`

Sets how nested App Folder names are displayed. Requires admin access and the
mutation trust header.

Body:

```json
{
  "titleFormat": "parent-plus-folder"
}
```

Allowed values are `folder` and `parent-plus-folder`. The response contains the
saved `titleFormat`. This changes presentation immediately and does not require
a scan or rebuild.

### `PUT /api/admin/settings/stories-mode`

Sets how folders literally named `stories` are interpreted.

Body:

```json
{
  "treatStoriesAsFolders": false
}
```

Success:

```json
{
  "treatStoriesAsFolders": false
}
```

Notes:

- `false` enables the default reserved-stories mode
- `true` keeps `stories/` folders behaving like ordinary app folders
- this endpoint only saves the setting; use `POST /api/admin/rescan` afterward, or `POST /api/admin/rebuild-index` when `libraryIndex.rebuildRequired` is true

### `PUT /api/admin/settings/excluded-folders`

Sets the runtime custom excluded-folder rules.

Body:

```json
{
  "rules": [
    "@eaDir",
    "Archive/cache"
  ]
}
```

Success:

```json
{
  "envExcludedFolders": [],
  "customExcludedFolders": [
    "@eaDir",
    "Archive/cache"
  ],
  "effectiveExcludedFolders": [
    "@eaDir",
    "Archive/cache"
  ],
  "requiresScan": true
}
```

### `PATCH /api/folders/:slug`

Updates the display metadata for one App Folder.

Body:

```json
{
  "name": "Trips",
  "description": "Weekend city breaks."
}
```

Errors:

- `404` with `{"message":"Folder not found"}`

### `POST /api/folders/:slug/cover`

Sets the folder avatar or cover image to a specific post that already belongs
to the same folder.

Body:

```json
{
  "imageId": 42
}
```

Success:

```json
{
  "ok": true
}
```

### `GET /api/admin/folders/:slug/share-links`

This route is read-only but `admin`-only.

Returns share-link and folder-password status for one folder.

Response shape:

```json
{
  "links": [],
  "password": {
    "enabled": false,
    "updatedAt": null
  },
  "publicFolderUrl": "/folders/oslo",
  "publicAccess": false
}
```

Each link item includes:

- `id`
- `folderId`
- `tokenPrefix`
- `expiresAt`
- `revokedAt`
- `createdAt`
- `lastUsedAt`
- `status` as `active`, `expired`, or `revoked`

The token hash is never returned.

### `POST /api/admin/folders/:slug/share-links`

Creates a read-only share link for one folder.

Body:

```json
{
  "expiresIn": "24h",
  "customExpiresAt": null,
  "unlimited": false
}
```

Allowed `expiresIn` values:

- `1h`
- `24h`
- `7d`
- `custom`
- `unlimited`

For `custom`, provide an ISO timestamp in `customExpiresAt`. `unlimited=true`
or `expiresIn=unlimited` creates a no-expiry link that can still be revoked.

Success:

```json
{
  "ok": true,
  "shareUrl": "/share/oslo#token=raw-token-shown-once",
  "link": {
    "id": 7,
    "folderId": 1,
    "tokenPrefix": "abcd1234",
    "expiresAt": "2026-06-11T12:00:00.000Z",
    "revokedAt": null,
    "createdAt": "2026-06-10T12:00:00.000Z",
    "lastUsedAt": null,
    "status": "active"
  }
}
```

The raw token appears only inside `shareUrl` in this creation response.

### `DELETE /api/admin/folders/:slug/share-links/:linkId`

Revokes one share link.

Success:

```json
{
  "ok": true,
  "link": {}
}
```

### `PUT /api/admin/folders/:slug/share-password`

Sets or changes a reusable folder password.

Body:

```json
{
  "password": "folder-password"
}
```

Notes:

- password minimum length is `8`
- changing the password invalidates older password-based share sessions
- the raw password is never returned or stored

### `DELETE /api/admin/folders/:slug/share-password`

Removes the reusable folder password and invalidates password-based share
sessions.

Success:

```json
{
  "ok": true,
  "password": {
    "enabled": false,
    "updatedAt": null
  }
}
```

### `POST /api/share/folders/:slug/unlock-link`

Verifies a raw share-link token and sets the separate `foldergram_share_session`
cookie.

Body:

```json
{
  "token": "raw-token-from-url-fragment"
}
```

Success:

```json
{
  "ok": true
}
```

Expired, revoked, or otherwise invalid links return `403`.

### `POST /api/share/folders/:slug/unlock-password`

Verifies a reusable folder password and sets the same share-session cookie.

Body:

```json
{
  "password": "folder-password"
}
```

Success:

```json
{
  "ok": true
}
```

### `PATCH /api/posts/:id/caption`

Updates the custom caption for one visible post.

Body:

```json
{
  "caption": "Weekend ferry ride."
}
```

Notes:

- admin-only
- `caption` is trimmed before save
- empty or whitespace-only input clears the custom caption back to `null`
- maximum custom caption length is `300`
- missing or non-visible posts return `404`

Success:

```json
{
  "ok": true,
  "image": {}
}
```

`image` contains the updated post payload so the client can refresh loaded
surfaces immediately.

### `POST /api/posts/:id/like`

Marks a post as liked.

Success:

```json
{
  "ok": true,
  "id": 42,
  "liked": true
}
```

Errors:

- `404` with `{"message":"Image not found"}` when the post does not exist or is deleted
- `403` when trust requirements are missing

### `DELETE /api/posts/:id/like`

Removes a like.

Success:

```json
{
  "ok": true,
  "id": 42,
  "liked": false
}
```

### `POST /api/posts/:id/save`

Adds a post to the default saved collection.

Success:

```json
{
  "ok": true,
  "imageId": 42,
  "isSaved": true
}
```

### `DELETE /api/posts/:id/save`

Removes a post from the default saved collection and clears any custom shared
collection memberships for that post.

Success:

```json
{
  "ok": true,
  "imageId": 42,
  "isSaved": false
}
```

### `POST /api/collections`

Creates a new shared custom collection.

Body:

```json
{
  "name": "Trip Picks"
}
```

Success:

```json
{
  "ok": true,
  "collection": {}
}
```

### `PATCH /api/collections/:slug`

Renames one shared custom collection.

Body:

```json
{
  "name": "Best of Summer"
}
```

Errors:

- `404` with `{"message":"Collection not found"}`

### `DELETE /api/collections/:slug`

Deletes one shared custom collection.

Deleting a custom collection does not unsave the underlying posts if they are
still present in the default saved collection.

### `POST /api/collections/:slug/posts/:id`

Adds a post to one shared collection.

Success:

```json
{
  "ok": true,
  "imageId": 42,
  "isSaved": true
}
```

### `DELETE /api/collections/:slug/posts/:id`

Removes a post from one shared collection.

If the target collection is the default saved collection, the server clears all
shared collection membership for that post.

### `POST /api/posts/:id/trash`

Moves a post into Trash without removing the original file from disk.

Success:

```json
{
  "ok": true,
  "id": 42,
  "folderSlug": "oslo"
}
```

### `POST /api/posts/:id/restore`

Restores a post from Trash.

Success:

```json
{
  "ok": true,
  "id": 42,
  "folderSlug": "oslo"
}
```

### `DELETE /api/posts/:id`

Permanently deletes every physical member of the post:

- each source file from disk
- each thumbnail derivative
- each preview derivative

A single-item post has one member; a carousel has all of its ordered members
removed. Files are quarantined before the post, its relationships, and folder
avatar state are updated in one database transaction. A pre-commit failure
restores the files and leaves the post unchanged. Interrupted operations are
recovered automatically without making a committed deletion visible again.

Success:

```json
{
  "ok": true,
  "id": 42,
  "folderSlug": "oslo"
}
```

Errors:

- `404` with `{"message":"Image not found"}`
- `403` for viewer sessions
- `403` when trust requirements are missing

### `DELETE /api/folders/:slug`

Query parameters:

| Param | Type | Default | Notes |
| --- | --- | --- | --- |
| `deleteSourceFolder` | boolean | `false` | Accepts `true` or `false`. |

When `deleteSourceFolder=false`:

- media owned by that App Folder, including reserved stories and Carousel items, is permanently deleted along with its derivatives
- independent child App Folders below that path are kept
- Foldergram tries to remove now-empty directories

When `deleteSourceFolder=true`:

- the source folder subtree is removed from disk
- cached derivatives for the indexed media in that subtree are removed
- all indexed child folders under that subtree are removed

Success shape:

```json
{
  "ok": true,
  "slug": "oslo",
  "deletedImageCount": 12,
  "deletedFolderCount": 1,
  "deletedSourceFolder": false
}
```

Errors:

- `404` with `{"message":"Folder not found"}`
- `403` for viewer sessions
- `403` when trust requirements are missing

### `POST /api/admin/scan-operations/:id/:action`

Requires library-management access. Pass the current operation UUID and `pause`, `resume`, or `cancel`. The response acknowledges the request immediately with `{ ok: true, operation: { id, state, controls } }`. Poll scan progress for the resulting state and source run result.

A stale ID or an action unavailable in the current state returns `409 Conflict`. Repeated pause while pausing or paused, resume while running, and cancellation while cancelling or cancelled are safe. Pause and cancellation are cooperative, so already admitted work can finish before the operation settles. The operation ID spans all sources in a manual library scan.

### `POST /api/admin/rescan`

Runs a manual scan against the current library and then starts the development
watcher.

Optional JSON body:

```json
{
  "repairDerivatives": false
}
```

| Request | Behavior |
| --- | --- |
| No body, `{}`, or `{"repairDerivatives": true}` | Preserve the scan-and-repair behavior, including unchanged derivative verification. |
| `{"repairDerivatives": false}` | Scan for gallery changes and skip ordinary unchanged derivative verification. |

Invalid JSON or a non-boolean `repairDerivatives` value returns `400` without
starting a scan. The field defaults to `true` for backward compatibility with
existing scripts that call this route without a body.

Success:

```json
{
  "ok": true,
  "lastScan": {
    "id": 7,
    "status": "completed",
    "scanned_files": 120
  }
}
```

Notes:

- in `SCAN_MEDIA_ERROR_MODE=skip`, a successful rescan can also return `"status": "completed_with_errors"` when supported media was skipped and reported
- quick scans still discover files, read source stats, reconcile removals, and perform any one-time derivative migration work. They skip verification and repair of unchanged generated derivatives.
- `{"repairDerivatives": true}` also checks thumbnails and previews for unchanged files. Switching videos to streaming and removing their previews is a separate action.

Errors:

- `409` with the library-rebuild-required message when the gallery root changed
- `403` for viewer sessions
- `500` for scan failures surfaced from the scanner

### Switch video playback modes

These admin routes use `/api/admin/video-previews/reclamation` to switch to
streaming and remove previews, or `/api/admin/video-previews/generation` to
switch to saved previews. Send `{ "sourceId": 12 }` to assess one local source,
or `{}` to assess all local sources. Generation counts enabled local sources
only.

| Method and path | What it does |
| --- | --- |
| `GET` on the base path | Lists local sources and returns the latest job for this operation. For generation in previews mode, `streamingCount` is the number of indexed local videos still set to streaming. For cleanup in streaming mode, `cleanupPending` reports whether indexed videos still need switching. It is a database-only hint, not a check for leftover files; an explicit assessment checks the preview files on disk. |
| `POST` on the base path | Starts an assessment and returns the job. |
| `GET /:id` | Returns the estimate, progress, or final results. |
| `POST /:id/confirm` | Starts switching after assessment. |
| `POST /:id/cancel` | Asks the job to stop between items. |
| `POST /:id/retry` | Resumes interrupted or retryable work. |

Accepted POSTs return `202` with the job. Poll `GET /:id` until its state
changes. A `409` means the operation is unavailable for the source or current
job state. Assessment and confirmation require the matching configured playback
mode. Existing jobs can be read and recovered in either mode. All POSTs require
the usual admin and mutation checks.

### `POST /api/admin/rebuild-index`

Stops the watcher, clears the indexed library tables, rescans the current
gallery root, and then restarts the watcher.

Matching cached derivatives already on disk are left in place and can be reused.
In `DERIVATIVE_MODE=lazy`, this rebuild does not pre-generate missing thumbnails
or required previews.

This resets:

- `likes`
- `images`
- `folders`
- `folder_scan_state`
- `scan_runs`

Shared collection memberships tied to the old image rows are also removed as
part of the image reset.

### `POST /api/admin/rebuild-thumbnails`

Stops the watcher, clears the thumbnail cache, regenerates thumbnails and video
poster images from indexed media, and restarts the watcher.

It does **not** reset:

- previews
- likes
- folder records
- scan history

Errors:

- `409` with the library-rebuild-required message when a library-index rebuild is required
- `403` for viewer sessions

### `POST /api/admin/places/geodata/prepare`

Downloads and prepares the offline GeoNames dataset used for Places.

Success:

```json
{
  "ok": true,
  "status": {
    "prepared": true
  }
}
```

### `POST /api/admin/places/rebuild`

Rebuilds place assignments for already indexed photos using their stored GPS
metadata.

Success:

```json
{
  "ok": true,
  "processed": 120,
  "assigned": 84,
  "skipped": 36
}
```

## Client helpers

The frontend wraps these endpoints in `client/src/api/gallery.ts`.

Those helpers are the best reference for current client-side usage, including:

- default page sizes
- when `mediaType` is sent
- which routes are expected to return `items` arrays versus single objects

## Post-oriented carousel API

Feed and detail objects include `postType`, `itemCount`, ordered `mediaItems`, and a display-safe `carouselTitle`. Each member identifies its physical asset with `imageId`; original and derivative delivery remains asset-oriented. Canonical post routes are:

- `GET /api/posts/:id`
- `PATCH /api/posts/:id/caption`
- `GET /api/posts/:id/collections`
- `POST|DELETE /api/posts/:id/like`
- `POST|DELETE /api/posts/:id/save`
- `POST /api/posts/:id/trash` and `/restore`
- `DELETE /api/posts/:id`
- `GET /api/share/posts/:id`
- `POST|DELETE /api/collections/:slug/posts/:id`

- `POST /api/admin/settings/carousels-as-folders` (`{ treatCarouselsAsFolders: boolean }`)
- `POST /api/admin/settings/carousels-migration-decision` (`{ decision: 'restore' | 'carousels' }`)

Admin settings mutations for carousel mode store the mode and migration decision atomically, then return `200 OK` with updated `AppStats`. They do not start a library scan. Use `POST /api/admin/rescan` afterward to reindex folders and posts with the selected mode. When `libraryIndex.rebuildRequired` is true, use `POST /api/admin/rebuild-index` instead. Status keeps `carouselsMigration.reconciliationPending` true until a successful full scan records the selected mode as applied.

The matching `/api/images/:id` routes remain compatibility aliases and interpret
the number only as a physical `images.id`. They never fall back to a colliding
post ID. `/post/:id` is canonical in the browser, while `/image/:id` remains an
alias. Derivative routes remain image-oriented because they identify physical
media assets. Status responses distinguish `indexedPosts`, `indexedMediaAssets`,
`indexedCarousels`, and single-video `indexedVideos`; scan summaries may include
`warning_count` and `warning_text`. Carousel mode and migration state are
available in `preferences.treatCarouselsAsFolders` and `carouselsMigration`.
