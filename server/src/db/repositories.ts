import { appConfig } from '../config/env.js';
import { databaseManager } from './database.js';
import { isImmichSource, primaryLocalSource } from '../sources/local-source.js';
import { SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX, SHARE_SESSION_SECRET_SETTING_KEY } from '../constants/app-setting-keys.js';
import { normalizePath, safeJoin } from '../utils/path-utils.js';
import { REEL_RECOMMENDED_WINDOW_SIZE, REEL_RECOMMENDED_WINDOW_SLICES } from '../utils/reels-utils.js';
import { resolveUniqueSlug, slugifyFolderName } from '../utils/slug.js';
import type {
  AppSettingRecord,
  CollectionMembershipRecord,
  CollectionRecord,
  CollectionSummaryRecord,
  FeedImage,
  FeedPost,
  FolderAvatarSource,
  FolderDirectorySort,
  FolderDirectoryQuery,
  FolderDirectoryPage,
  FolderImageOrder,
  FolderRole,
  FolderScanStateRecord,
  FolderShareLinkRecord,
  FolderSharePasswordRecord,
  ImageDetail,
  ImageRecord,
  LikeRecord,
  MediaType,
  PlaceKind,
  PlaceRecord,
  PlaybackStrategy,
  PostDetail,
  PostItemRecord,
  PostMediaItem,
  PostRecord,
  PostType,
  ReelCandidate,
  FolderRecord,
  FolderSummaryRecord,
  ScanRunRecord,
  TrashImage,
  TrashPost,
  TakenAtSource
} from '../types/models.js';

import type { DatabaseSync } from 'node:sqlite';

const database = new Proxy({} as DatabaseSync, {
  get(_target, prop) {
    const conn = databaseManager.connection as any;
    const value = conn[prop];
    return typeof value === 'function' ? value.bind(conn) : value;
  }
});

const EFFECTIVE_FEED_TIME_SQL = 'COALESCE(posts.taken_at, posts.sort_timestamp)';
const EFFECTIVE_IMAGE_FEED_TIME_SQL = 'COALESCE(images.taken_at, images.sort_timestamp)';
const DEFAULT_COLLECTION_SLUG = 'saved';
const DEFAULT_COLLECTION_NAME = 'Saved';
const COVER_FILENAMES = ['cover.jpg', 'cover.jpeg', 'cover.png', 'cover.webp', 'cover.avif', 'cover.gif'] as const;
const COVER_FILENAME_SQL = COVER_FILENAMES.map((name) => `'${name}'`).join(', ');
const LOCAL_SOURCE_IDS_SQL = "SELECT id FROM media_sources WHERE kind = 'local'";
const IMMICH_SOURCE_IDS_SQL = "SELECT id FROM media_sources WHERE kind = 'immich'";
const SOURCE_FOLDER_VISIBLE_SQL = "EXISTS (SELECT 1 FROM media_sources WHERE media_sources.id=folders.source_id AND enabled=1 AND (kind='local' OR (status!='revoked' AND folders.remote_visible=1)))";
const POST_SOURCE_COLUMNS_SQL = `
    posts.source_id AS sourceId,
    (SELECT kind FROM media_sources WHERE id=posts.source_id) AS sourceKind,
    (SELECT name FROM media_sources WHERE id=posts.source_id) AS sourceName,
    (SELECT CASE WHEN kind='local' THEN COALESCE(json_extract(config_json,'$.readOnlyOriginals'),0)=0 ELSE 0 END FROM media_sources WHERE id=posts.source_id) AS canWriteOriginals,
    (SELECT CASE WHEN kind='local' THEN 1 ELSE COALESCE(json_extract(config_json,'$.allowOriginals'),0) END FROM media_sources WHERE id=posts.source_id) AS originalDownloadsAllowed,
    (SELECT CASE WHEN kind='immich' AND json_extract(config_json,'$.homeFeedImageQuality')='high' THEN 'high' ELSE 'standard' END FROM media_sources WHERE id=posts.source_id) AS homeFeedImageQuality
`;
const folderSourceId = (folderId: number): number => {
  const folder = database.prepare('SELECT source_id FROM folders WHERE id = ?').get(folderId) as { source_id: number } | undefined;
  if (!folder) throw new Error('Folder not found.');
  return folder.source_id;
};
const NORMAL_FOLDER_ROLE_SQL = "folders.role = 'normal' AND " + SOURCE_FOLDER_VISIBLE_SQL;
const NORMAL_FOLDER_ID_SUBQUERY_SQL = `SELECT id FROM folders WHERE ${NORMAL_FOLDER_ROLE_SQL}`;
const POST_FOLDER_MEMBERSHIP_SQL = `posts.id IN (SELECT id FROM posts WHERE folder_id=? UNION SELECT membership_items.post_id FROM folder_media_memberships AS memberships JOIN post_items AS membership_items ON membership_items.image_id=memberships.image_id WHERE memberships.folder_id=?)`;

const VISIBLE_IMAGE_WHERE_SQL =
  `images.is_deleted = 0 AND images.is_trashed = 0 AND (images.source_id IN (${IMMICH_SOURCE_IDS_SQL}) OR LOWER(images.filename) NOT IN (${COVER_FILENAME_SQL})) AND ${NORMAL_FOLDER_ROLE_SQL}`;
const VISIBLE_IMAGE_WHERE_UNSCOPED_SQL =
  `is_deleted = 0 AND is_trashed = 0 AND (source_id IN (${IMMICH_SOURCE_IDS_SQL}) OR LOWER(filename) NOT IN (${COVER_FILENAME_SQL})) AND folder_id IN (${NORMAL_FOLDER_ID_SUBQUERY_SQL})`;

const NOT_EXPLICIT_FOLDER_COVER_SQL =
  `NOT EXISTS (` +
  `SELECT 1 FROM post_items AS cover_items ` +
  `INNER JOIN images AS cover_images ON cover_images.id = cover_items.image_id ` +
  `WHERE cover_items.post_id = posts.id ` +
  `AND cover_items.position = 1 ` +
  `AND cover_images.source_id IN (${LOCAL_SOURCE_IDS_SQL}) AND cover_images.folder_id = posts.folder_id ` +
  `AND LOWER(cover_images.filename) IN (${COVER_FILENAME_SQL})` +
  `)`;

const VISIBLE_POST_WHERE_SQL =
  `posts.is_deleted = 0 AND posts.is_trashed = 0 AND ${NORMAL_FOLDER_ROLE_SQL} AND ${NOT_EXPLICIT_FOLDER_COVER_SQL}`;
const VISIBLE_POST_WHERE_UNSCOPED_SQL =
  `is_deleted = 0 AND is_trashed = 0 AND folder_id IN (${NORMAL_FOLDER_ID_SUBQUERY_SQL}) AND ${NOT_EXPLICIT_FOLDER_COVER_SQL}`;

const STORY_IMAGE_WHERE_SQL = 'images.is_deleted = 0 AND images.is_trashed = 0';
const STORY_IMAGE_WHERE_UNSCOPED_SQL = 'is_deleted = 0 AND is_trashed = 0';

// Keep the owner-indexed story folders on the outer side even without planner
// statistics; starting from visible images can scan the whole library per folder.
const HAS_AVATAR_STORY_SQL = `
  EXISTS (
    SELECT 1
    FROM folders AS story_folders
    CROSS JOIN images AS story_images ON story_images.folder_id = story_folders.id
    WHERE story_folders.story_owner_folder_id = folders.id
      AND story_folders.role IN ('story_root', 'story_capsule')
      AND story_images.is_deleted = 0
      AND story_images.is_trashed = 0
    LIMIT 1
  )
`;

const ACTIVE_FOLDER_AVATAR_IMAGE_ID_SQL = `
  SELECT avatar_images.id
  FROM images AS avatar_images
  WHERE avatar_images.id = folders.avatar_image_id
    AND (
      avatar_images.folder_id = folders.id
      OR EXISTS (SELECT 1 FROM folder_media_memberships WHERE image_id=avatar_images.id AND folder_id=folders.id)
      OR EXISTS (
        SELECT 1
        FROM folders AS avatar_source_folders
        WHERE avatar_source_folders.id = avatar_images.folder_id
          AND avatar_source_folders.role = 'carousel_source'
          AND avatar_source_folders.carousel_owner_folder_id = folders.id
      )
    )
    AND avatar_images.is_deleted = 0
    AND avatar_images.is_trashed = 0
  LIMIT 1
`;

const EXPLICIT_FOLDER_COVER_IMAGE_ID_SQL = `
  SELECT cover_images.id
  FROM images AS cover_images
  WHERE cover_images.source_id IN (${LOCAL_SOURCE_IDS_SQL}) AND cover_images.folder_id = folders.id
    AND cover_images.is_deleted = 0
    AND cover_images.is_trashed = 0
    AND LOWER(cover_images.filename) IN (${COVER_FILENAME_SQL})
  ORDER BY
    CASE LOWER(cover_images.filename)
      WHEN 'cover.jpg' THEN 1
      WHEN 'cover.jpeg' THEN 2
      WHEN 'cover.png' THEN 3
      WHEN 'cover.webp' THEN 4
      WHEN 'cover.avif' THEN 5
      WHEN 'cover.gif' THEN 6
      ELSE 7
    END,
    cover_images.id ASC
  LIMIT 1
`;

const NEWEST_POST_AVATAR_IMAGE_ID_SQL = `
  SELECT pi.image_id
  FROM posts AS p
  JOIN post_items AS pi ON pi.post_id = p.id AND pi.position = 1
  JOIN images AS fallback_images ON fallback_images.id = pi.image_id
  WHERE p.id IN (SELECT id FROM posts WHERE folder_id=folders.id UNION SELECT post_id FROM folder_media_memberships JOIN post_items ON post_items.image_id=folder_media_memberships.image_id WHERE folder_id=folders.id)
    AND p.is_deleted = 0
    AND p.is_trashed = 0
  ORDER BY p.sort_timestamp DESC, p.id DESC
  LIMIT 1
`;

const FOLDER_SUMMARY_AVATAR_IMAGE_ID_SQL = `
  COALESCE(
    (${ACTIVE_FOLDER_AVATAR_IMAGE_ID_SQL}),
    (${EXPLICIT_FOLDER_COVER_IMAGE_ID_SQL}),
    (${NEWEST_POST_AVATAR_IMAGE_ID_SQL})
  )
`;

// Scope aggregation to the requested folders. A detail lookup must not aggregate the
// rest of the library. Materialize the chosen avatar ID so its path uses one join.
function folderSummaryCtes(whereSql: string): string {
  return `
    WITH folder_candidates AS MATERIALIZED (
      SELECT folders.*, source.kind AS source_kind, source.name AS source_name, source.managed_by AS source_managed_by,
        CASE WHEN source.kind = 'local' THEN COALESCE(json_extract(source.config_json, '$.readOnlyOriginals'), 0) = 0 ELSE 0 END AS can_write_originals
      FROM folders JOIN media_sources AS source ON source.id = folders.source_id
      WHERE (${whereSql}) AND source.enabled = 1 AND (source.kind = 'local' OR (source.status <> 'revoked' AND folders.remote_visible = 1))
    ), folder_post_ids AS MATERIALIZED (
      SELECT posts.id AS post_id, posts.folder_id AS folder_id
      FROM folder_candidates JOIN posts ON posts.folder_id=folder_candidates.id
      WHERE posts.is_deleted=0 AND posts.is_trashed=0
      UNION
      SELECT post_items.post_id, memberships.folder_id
      FROM folder_candidates JOIN folder_media_memberships AS memberships ON memberships.folder_id=folder_candidates.id
      JOIN post_items ON post_items.image_id=memberships.image_id
    ), folder_media_stats AS (
      SELECT folders.id AS folder_id,
        COUNT(DISTINCT posts.id) AS post_count,
        SUM(CASE WHEN post_items.position = 1 AND NOT (
          images.source_id IN (${LOCAL_SOURCE_IDS_SQL}) AND images.folder_id = posts.folder_id AND LOWER(images.filename) IN (${COVER_FILENAME_SQL})
        ) THEN 1 ELSE 0 END) AS image_count,
        SUM(CASE WHEN post_items.position = 1 AND posts.post_type = 'carousel' AND NOT (
          images.source_id IN (${LOCAL_SOURCE_IDS_SQL}) AND images.folder_id = posts.folder_id AND LOWER(images.filename) IN (${COVER_FILENAME_SQL})
        ) THEN 1 ELSE 0 END) AS carousel_count,
        SUM(CASE WHEN post_items.position = 1 AND posts.post_type = 'single'
          AND images.media_type = 'video' THEN 1 ELSE 0 END) AS video_count,
        MAX(images.mtime_ms) AS latest_image_mtime_ms
      FROM folder_candidates AS folders
      LEFT JOIN folder_post_ids ON folder_post_ids.folder_id=folders.id
      LEFT JOIN posts ON posts.id=folder_post_ids.post_id AND posts.is_deleted=0 AND posts.is_trashed=0
      LEFT JOIN post_items ON post_items.post_id = posts.id
      LEFT JOIN images ON images.id = post_items.image_id
      GROUP BY folders.id
    ), folder_summaries AS MATERIALIZED (
      SELECT folders.*, folder_media_stats.post_count, folder_media_stats.image_count,
        folder_media_stats.carousel_count, folder_media_stats.video_count,
        folder_media_stats.latest_image_mtime_ms,
        ${FOLDER_SUMMARY_AVATAR_IMAGE_ID_SQL} AS summary_avatar_image_id
      FROM folder_candidates AS folders
      JOIN folder_media_stats ON folder_media_stats.folder_id = folders.id
    )
  `;
}

const FOLDER_SUMMARY_COLUMNS_SQL = `
  folders.*,
  CASE WHEN ${HAS_AVATAR_STORY_SQL} THEN 1 ELSE 0 END AS has_avatar_story,
  summary_avatar.thumbnail_path AS summary_avatar_thumbnail_path
`;
const FOLDER_SUMMARY_AVATAR_JOIN_SQL = `
  LEFT JOIN images AS summary_avatar ON summary_avatar.id = folders.summary_avatar_image_id
`;
const FOLDER_SUMMARY_VISIBILITY_SQL = `(post_count > 0 OR summary_avatar_image_id IS NOT NULL OR (folders.source_id IN (${IMMICH_SOURCE_IDS_SQL}) AND folders.remote_visible=1))`;
const FOLDER_DIRECTORY_ORDER_SQL: Record<FolderDirectorySort, string> = {
  'recent-desc': 'folders.latest_image_mtime_ms DESC, folders.name COLLATE NOCASE ASC, folders.folder_path COLLATE NOCASE ASC, folders.id ASC',
  'images-desc': 'folders.image_count DESC, folders.name COLLATE NOCASE ASC, folders.folder_path COLLATE NOCASE ASC, folders.id ASC',
  'name-asc': 'folders.name COLLATE NOCASE ASC, folders.folder_path COLLATE NOCASE ASC, folders.id ASC',
  'name-desc': 'folders.name COLLATE NOCASE DESC, folders.folder_path COLLATE NOCASE ASC, folders.id ASC',
  'path-asc': 'folders.folder_path COLLATE NOCASE ASC, folders.id ASC'
};

function getQualifiedFolderPostOrderSql(order: FolderImageOrder): string {
  return order === 'oldest'
    ? 'posts.sort_timestamp ASC, posts.id ASC'
    : 'posts.sort_timestamp DESC, posts.id DESC';
}

function getUnscopedFolderPostOrderSql(order: FolderImageOrder): string {
  return order === 'oldest'
    ? 'sort_timestamp ASC, id ASC'
    : 'sort_timestamp DESC, id DESC';
}

const POST_CAPTION_SEARCH_SQL = 'LOWER(COALESCE(posts.caption, \'\'))';
const IMAGE_FILENAME_SEARCH_SQL = 'LOWER(images.filename)';
const FOLDER_NAME_SEARCH_SQL = 'LOWER(folders.name)';
const FOLDER_SLUG_SEARCH_SQL = 'LOWER(folders.slug)';
const FOLDER_PATH_SEARCH_SQL = 'LOWER(folders.folder_path)';
const POST_SOURCE_PATH_SEARCH_SQL = 'LOWER(posts.source_path)';
const EXIF_CAMERA_MAKE_SEARCH_SQL =
  "LOWER(COALESCE(CASE WHEN json_valid(images.exif_json) THEN json_extract(images.exif_json, '$.cameraMake') END, ''))";
const EXIF_CAMERA_MODEL_SEARCH_SQL =
  "LOWER(COALESCE(CASE WHEN json_valid(images.exif_json) THEN json_extract(images.exif_json, '$.cameraModel') END, ''))";
const EXIF_LENS_MODEL_SEARCH_SQL =
  "LOWER(COALESCE(CASE WHEN json_valid(images.exif_json) THEN json_extract(images.exif_json, '$.lensModel') END, ''))";

const MEDIA_SEARCH_FIELD_SQL = [
  POST_CAPTION_SEARCH_SQL,
  IMAGE_FILENAME_SEARCH_SQL,
  FOLDER_NAME_SEARCH_SQL,
  FOLDER_SLUG_SEARCH_SQL,
  FOLDER_PATH_SEARCH_SQL,
  POST_SOURCE_PATH_SEARCH_SQL,
  EXIF_CAMERA_MAKE_SEARCH_SQL,
  EXIF_CAMERA_MODEL_SEARCH_SQL,
  EXIF_LENS_MODEL_SEARCH_SQL
] as const;

const POST_SAVED_SELECT_SQL = `
  CASE WHEN EXISTS (
    SELECT 1
    FROM collections
    INNER JOIN collection_items ON collection_items.collection_id = collections.id
    WHERE collections.is_default = 1
      AND collection_items.post_id = posts.id
  ) THEN 1 ELSE 0 END AS isSaved
`;

const BASE_POST_SELECT_SQL = `
  SELECT
    posts.id,
    ${POST_SOURCE_COLUMNS_SQL},
    posts.folder_id AS folderId,
    folders.slug AS folderSlug,
    folders.name AS folderName,
    folders.folder_path AS folderPath,
    images.filename,
    posts.caption AS caption,
    posts.post_type AS postType,
    posts.source_path AS sourcePath,
    images.width,
    images.height,
    images.media_type AS mediaType,
    images.duration_ms AS durationMs,
    images.is_animated AS isAnimated,
    images.thumbnail_path AS thumbnailUrl,
    images.preview_path AS previewUrl,
    images.file_size AS fileSize,
    images.playback_strategy AS playbackStrategy,
    images.video_delivery_policy AS videoDeliveryPolicy,
    posts.sort_timestamp AS sortTimestamp,
    posts.taken_at AS takenAt,
    ${POST_SAVED_SELECT_SQL},
    places.id AS placeId,
    places.slug AS placeSlug,
    places.display_name AS placeName,
    places.kind AS placeKind,
    places.is_approximate AS placeIsApproximate
  FROM posts
  INNER JOIN folders ON folders.id = posts.folder_id
  JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
  JOIN images ON images.id = post_items.image_id
  LEFT JOIN places ON places.id = posts.place_id
`;

const REEL_CANDIDATE_SELECT_SQL = `
  SELECT
    posts.id,
    ${POST_SOURCE_COLUMNS_SQL},
    posts.folder_id AS folderId,
    folders.slug AS folderSlug,
    folders.name AS folderName,
    folders.folder_path AS folderPath,
    images.filename,
    posts.caption AS caption,
    posts.post_type AS postType,
    posts.source_path AS sourcePath,
    images.width,
    images.height,
    images.media_type AS mediaType,
    images.duration_ms AS durationMs,
    images.is_animated AS isAnimated,
    images.thumbnail_path AS thumbnailUrl,
    images.preview_path AS previewUrl,
    images.playback_strategy AS playbackStrategy,
    images.video_delivery_policy AS videoDeliveryPolicy,
    posts.sort_timestamp AS sortTimestamp,
    posts.taken_at AS takenAt,
    ${POST_SAVED_SELECT_SQL},
    places.id AS placeId,
    places.slug AS placeSlug,
    places.display_name AS placeName,
    places.kind AS placeKind,
    places.is_approximate AS placeIsApproximate,
    likes.created_at AS likedAt
`;

const REEL_CANDIDATE_JOINS_SQL = `
  INNER JOIN folders ON folders.id = posts.folder_id
  JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
  JOIN images ON images.id = post_items.image_id
  LEFT JOIN places ON places.id = posts.place_id
  LEFT JOIN likes ON likes.post_id = posts.id
`;

const REEL_CANDIDATE_ID_FROM_SQL = `
  FROM posts
  INNER JOIN folders ON folders.id = posts.folder_id
  JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
  JOIN images ON images.id = post_items.image_id
`;

const REEL_CANDIDATE_ID_LIKED_FROM_SQL = `
  ${REEL_CANDIDATE_ID_FROM_SQL}
  INNER JOIN likes ON likes.post_id = posts.id
`;

const REEL_CANDIDATE_WHERE_SQL = `
  ${VISIBLE_POST_WHERE_SQL}
  AND posts.post_type = 'single'
  AND images.media_type = 'video'
  AND (images.source_id IN (${IMMICH_SOURCE_IDS_SQL}) OR LOWER(images.filename) NOT IN (${COVER_FILENAME_SQL}))
`;

const REEL_RANDOM_ORDER_SQL = 'reel_random_rank(posts.id, ?), posts.id DESC';

interface MediaSearchSql {
  whereSql: string;
  whereParams: string[];
  rankSql: string;
  rankParams: string[];
}

function nowIso(): string {
  return new Date().toISOString();
}

function serializeAnimatedFlag(isAnimated: boolean | null | undefined): number {
  return isAnimated ? 1 : 0;
}

function normalizeSearchQuery(query: string): string {
  return query.trim().toLocaleLowerCase().replace(/\s+/g, ' ');
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

function buildFolderDirectoryFilterSql(search?: string, pathPrefix?: string): { whereSql: string; whereParams: string[] } {
  const clauses = ["folders.role = 'normal'"];
  const whereParams: string[] = [];
  if (pathPrefix) {
    clauses.push("SUBSTR(folders.folder_path, 1, LENGTH(?)) = ? COLLATE BINARY");
    whereParams.push(pathPrefix, pathPrefix);
  }
  const normalizedSearch = normalizeSearchQuery(search ?? '');

  if (normalizedSearch.length > 0) {
    for (const token of normalizedSearch.split(' ').filter(Boolean)) {
      const pattern = `%${escapeLikePattern(token)}%`;
      clauses.push(
        `(folder_search_text(folders.name) LIKE ? ESCAPE '\\' OR folder_search_text(folders.slug) LIKE ? ESCAPE '\\' OR folder_search_text(folders.folder_path) LIKE ? ESCAPE '\\' OR folder_search_text(REPLACE(folders.folder_path, '/', ' / ')) LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM folders AS parent_folder WHERE parent_folder.source_id = folders.source_id AND parent_folder.folder_path = folder_parent_path(folders.folder_path) AND folder_search_text(parent_folder.name) LIKE ? ESCAPE '\\'))`
      );
      whereParams.push(pattern, pattern, pattern, pattern, pattern);
    }
  }

  return {
    whereSql: clauses.join(' AND '),
    whereParams
  };
}

function isValidJson(str: string): boolean {
  try {
    JSON.parse(str);
    return true;
  } catch {
    return false;
  }
}

export function resolvePostIdByImageId(imageId: number): number | undefined {
  const itemRow = database.prepare('SELECT post_id FROM post_items WHERE image_id = ?').get(imageId) as { post_id: number } | undefined;
  return itemRow?.post_id;
}

export function resolveImageId(id: number): number {
  const imgRow = database.prepare('SELECT id FROM images WHERE id = ?').get(id) as { id: number } | undefined;
  if (imgRow) {
    return imgRow.id;
  }
  const itemRow = database.prepare('SELECT image_id FROM post_items WHERE post_id = ? ORDER BY position ASC LIMIT 1').get(id) as { image_id: number } | undefined;
  if (itemRow) {
    return itemRow.image_id;
  }
  return id;
}

function buildMediaSearchSql(query: string): MediaSearchSql | null {
  const normalizedQuery = normalizeSearchQuery(query);
  if (normalizedQuery.length === 0) {
    return null;
  }

  const normalizedTokens = [...new Set(normalizedQuery.split(' ').filter(Boolean))];
  const tokenClauseSql = `(${MEDIA_SEARCH_FIELD_SQL.map((fieldSql) => `${fieldSql} LIKE ? ESCAPE '\\'`).join(' OR ')})`;
  const whereSql = normalizedTokens.map(() => tokenClauseSql).join(' AND ');
  const whereParams = normalizedTokens.flatMap((token) =>
    MEDIA_SEARCH_FIELD_SQL.map(() => `%${escapeLikePattern(token)}%`)
  );
  const queryContainsPattern = `%${escapeLikePattern(normalizedQuery)}%`;
  const queryPrefixPattern = `${escapeLikePattern(normalizedQuery)}%`;

  const rankSqlParts = [
    `CASE
      WHEN ${POST_CAPTION_SEARCH_SQL} = ? THEN 250
      WHEN ${POST_CAPTION_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 190
      WHEN ${POST_CAPTION_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 150
      ELSE 0
    END`,
    `CASE
      WHEN ${IMAGE_FILENAME_SEARCH_SQL} = ? THEN 240
      WHEN ${IMAGE_FILENAME_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 180
      WHEN ${IMAGE_FILENAME_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 140
      ELSE 0
    END`,
    `CASE
      WHEN ${FOLDER_NAME_SEARCH_SQL} = ? THEN 120
      WHEN ${FOLDER_NAME_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 84
      WHEN ${FOLDER_NAME_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 56
      ELSE 0
    END`,
    `CASE
      WHEN ${FOLDER_SLUG_SEARCH_SQL} = ? THEN 76
      WHEN ${FOLDER_SLUG_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 52
      WHEN ${FOLDER_SLUG_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 36
      ELSE 0
    END`,
    `CASE WHEN ${FOLDER_PATH_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 32 ELSE 0 END`,
    `CASE WHEN ${POST_SOURCE_PATH_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 32 ELSE 0 END`,
    `CASE WHEN ${EXIF_CAMERA_MAKE_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 20 ELSE 0 END`,
    `CASE WHEN ${EXIF_CAMERA_MODEL_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 20 ELSE 0 END`,
    `CASE WHEN ${EXIF_LENS_MODEL_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 18 ELSE 0 END`
  ];
  const rankParams: string[] = [
    normalizedQuery,
    queryPrefixPattern,
    queryContainsPattern,
    normalizedQuery,
    queryPrefixPattern,
    queryContainsPattern,
    normalizedQuery,
    queryPrefixPattern,
    queryContainsPattern,
    normalizedQuery,
    queryPrefixPattern,
    queryContainsPattern,
    queryContainsPattern,
    queryContainsPattern,
    queryContainsPattern,
    queryContainsPattern,
    queryContainsPattern
  ];

  for (const token of normalizedTokens) {
    const tokenPattern = `%${escapeLikePattern(token)}%`;
    rankSqlParts.push(
      `CASE WHEN ${POST_CAPTION_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 20 ELSE 0 END`,
      `CASE WHEN ${IMAGE_FILENAME_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 18 ELSE 0 END`,
      `CASE WHEN ${FOLDER_NAME_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 12 ELSE 0 END`,
      `CASE WHEN ${FOLDER_SLUG_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 8 ELSE 0 END`,
      `CASE WHEN ${FOLDER_PATH_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 8 ELSE 0 END`,
      `CASE WHEN ${POST_SOURCE_PATH_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 8 ELSE 0 END`,
      `CASE WHEN ${EXIF_CAMERA_MAKE_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 6 ELSE 0 END`,
      `CASE WHEN ${EXIF_CAMERA_MODEL_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 6 ELSE 0 END`,
      `CASE WHEN ${EXIF_LENS_MODEL_SEARCH_SQL} LIKE ? ESCAPE '\\' THEN 6 ELSE 0 END`
    );
    rankParams.push(
      tokenPattern,
      tokenPattern,
      tokenPattern,
      tokenPattern,
      tokenPattern,
      tokenPattern,
      tokenPattern,
      tokenPattern,
      tokenPattern
    );
  }

  return {
    whereSql,
    whereParams,
    rankSql: rankSqlParts.join(' + '),
    rankParams
  };
}

export interface UpsertFolderInput {
  sourceId?: number;
  slug: string;
  name: string;
  folderPath: string;
  role?: FolderRole;
  storyOwnerFolderId?: number | null;
  carouselOwnerFolderId?: number | null;
}

export interface SaveFolderResult {
  folder: FolderRecord;
  wrote: boolean;
}

export interface CreateFolderShareLinkInput {
  folderId: number;
  tokenHash: string;
  tokenPrefix: string;
  expiresAt: string | null;
}

export interface UpsertFolderSharePasswordInput {
  folderId: number;
  passwordHash: string;
  passwordSalt: string;
}

export interface UpsertPostInput {
  existingPostId?: number;
  id?: number;
  folderId: number;
  placeId?: number | null;
  sourcePath: string;
  postType: PostType;
  caption?: string | null;
  companionCaption?: string | null;
  clearCaptionEdit?: boolean;
  sortTimestamp: number;
  takenAt?: number | null;
  takenAtSource?: TakenAtSource | null;
  isDeleted?: number;
  isTrashed?: number;
}

export interface UpsertImageInput {
  videoMetadataJson?: string | null;
  folderId: number;
  placeId?: number | null;
  assetKey?: string | null;
  filename: string;
  extension: string;
  relativePath: string;
  absolutePath: string;
  fileSize: number;
  width: number;
  height: number;
  displayOrientation?: number | null;
  mediaType: MediaType;
  mimeType: string;
  durationMs: number | null;
  isAnimated?: boolean | null;
  fingerprint: string;
  mtimeMs: number;
  firstSeenAt: string;
  sortTimestamp: number;
  caption?: string | null;
  companionCaption?: string | null;
  takenAt: number;
  takenAtSource: TakenAtSource;
  exifJson: string | null;
  thumbnailPath: string;
  previewPath: string;
  playbackStrategy?: PlaybackStrategy | null;
}

export interface RefreshIndexedImageInput {
  videoMetadataJson?: string | null;
  folderId: number;
  placeId?: number | null;
  assetKey?: string | null;
  filename: string;
  extension: string;
  relativePath: string;
  absolutePath: string;
  fileSize: number;
  width: number;
  height: number;
  displayOrientation?: number | null;
  mediaType: MediaType;
  mimeType: string;
  durationMs: number | null;
  isAnimated?: boolean | null;
  fingerprint: string;
  mtimeMs: number;
  sortTimestamp?: number;
  caption?: string | null;
  companionCaption?: string | null;
  takenAt: number;
  takenAtSource: TakenAtSource;
  exifJson: string | null;
  thumbnailPath: string;
  previewPath: string;
  playbackStrategy?: PlaybackStrategy | null;
}

export interface ReconcileImageMoveInput {
  videoMetadataJson?: string | null;
  id: number;
  folderId: number;
  placeId?: number | null;
  filename: string;
  extension: string;
  relativePath: string;
  absolutePath: string;
  fileSize: number;
  width: number;
  height: number;
  displayOrientation?: number | null;
  mediaType: MediaType;
  mimeType: string;
  durationMs: number | null;
  isAnimated?: boolean | null;
  fingerprint: string;
  mtimeMs: number;
  sortTimestamp?: number;
  caption?: string | null;
  companionCaption?: string | null;
  takenAt: number;
  takenAtSource: TakenAtSource;
  exifJson: string | null;
  playbackStrategy?: PlaybackStrategy | null;
}

export interface UpsertFolderScanStateInput {
  sourceId?: number;
  folderPath: string;
  signature: string;
  fileCount: number;
  maxMtimeMs: number;
  totalSize: number;
}

export interface UpsertCityPlaceInput {
  geonamesId: number;
  displayName: string;
  slug: string;
  latitude: number;
  longitude: number;
  cityName: string;
  admin1Name?: string | null;
  countryName?: string | null;
  countryCode?: string | null;
  confidence?: number | null;
}

export const folderRepository = {
  getAll(sourceId = primaryLocalSource().id): FolderRecord[] {
    return database.prepare('SELECT * FROM folders WHERE source_id = ? ORDER BY folder_path COLLATE NOCASE ASC').all(sourceId) as unknown as FolderRecord[];
  },

  listSlugs(): string[] {
    return (database.prepare('SELECT slug FROM folders').all() as Array<{ slug: string }>).map(row => row.slug);
  },

  getNormalBySlug(slug: string): FolderRecord | undefined {
    return database.prepare(`SELECT * FROM folders WHERE slug = ? AND ${NORMAL_FOLDER_ROLE_SQL}`).get(slug) as FolderRecord | undefined;
  },

  getAllSummaries(): FolderSummaryRecord[] {
    return database.prepare(`
      ${folderSummaryCtes("folders.role = 'normal'")}
      SELECT ${FOLDER_SUMMARY_COLUMNS_SQL}
      FROM folder_summaries AS folders
      ${FOLDER_SUMMARY_AVATAR_JOIN_SQL}
      WHERE ${FOLDER_SUMMARY_VISIBILITY_SQL}
      ORDER BY ${FOLDER_DIRECTORY_ORDER_SQL['recent-desc']}
    `).all() as unknown as FolderSummaryRecord[];
  },

  listSummariesPage(input: FolderDirectoryQuery): FolderDirectoryPage {
    const { whereSql, whereParams } = buildFolderDirectoryFilterSql(input.search, input.pathPrefix);
    const orderSql = FOLDER_DIRECTORY_ORDER_SQL[input.sort];
    // Count and page share the same materialized summaries, including when the
    // requested page is empty. Story and thumbnail enrichment runs only for the page.
    const rows = database.prepare(`
      ${folderSummaryCtes(whereSql)},
      directory_visible AS MATERIALIZED (
        SELECT * FROM folder_summaries AS folders WHERE ${FOLDER_SUMMARY_VISIBILITY_SQL}
      ), directory_page AS (
        SELECT * FROM directory_visible AS folders ORDER BY ${orderSql} LIMIT ? OFFSET ?
      )
      SELECT ${FOLDER_SUMMARY_COLUMNS_SQL}, directory_count.total AS directory_total
      FROM (SELECT COUNT(*) AS total FROM directory_visible) AS directory_count
      LEFT JOIN directory_page AS folders ON 1 = 1
      ${FOLDER_SUMMARY_AVATAR_JOIN_SQL}
      ORDER BY ${orderSql}
    `).all(...whereParams, input.limit, (input.page - 1) * input.limit) as unknown as
      Array<FolderSummaryRecord & { directory_total: number }>;
    return {
      items: rows.filter((row) => row.id !== null).map(({ directory_total, ...row }) => row),
      total: rows[0].directory_total
    };
  },

  getFeedFolderMetadata(ids: number[]) {
    if (ids.length === 0) return [];
    return database.prepare(`
      WITH selected_avatars AS MATERIALIZED (
        SELECT folders.id, ${FOLDER_SUMMARY_AVATAR_IMAGE_ID_SQL} AS summary_avatar_image_id
        FROM folders WHERE folders.id IN (SELECT value FROM json_each(?))
      )
      SELECT folders.id, summary_avatar.thumbnail_path,
        CASE WHEN ${HAS_AVATAR_STORY_SQL} THEN 1 ELSE 0 END AS has_avatar_story
      FROM selected_avatars
      JOIN folders ON folders.id = selected_avatars.id
      LEFT JOIN images AS summary_avatar ON summary_avatar.id = selected_avatars.summary_avatar_image_id
    `).all(JSON.stringify(ids)) as Array<{ id: number; thumbnail_path: string | null; has_avatar_story: number }>;
  },

  getNamesByFolderPaths(paths: string[], sourceId = primaryLocalSource().id): Map<string, string> {
    if (paths.length === 0) return new Map();
    const rows = database.prepare(`
      SELECT folder_path, name FROM folders WHERE source_id = ? AND folder_path IN (SELECT value FROM json_each(?))
    `).all(sourceId, JSON.stringify(paths)) as Array<{ folder_path: string; name: string }>;
    return new Map(rows.map((row) => [row.folder_path, row.name]));
  },

  getBySlug(slug: string): FolderRecord | undefined {
    return database.prepare('SELECT * FROM folders WHERE slug = ?').get(slug) as FolderRecord | undefined;
  },

  getById(id: number): FolderRecord | undefined {
    return database.prepare('SELECT * FROM folders WHERE id = ?').get(id) as FolderRecord | undefined;
  },

  getByFolderPath(folderPath: string, sourceId = primaryLocalSource().id): FolderRecord | undefined {
    return database
      .prepare('SELECT * FROM folders WHERE source_id = ? AND folder_path = ?')
      .get(sourceId, normalizePath(folderPath)) as FolderRecord | undefined;
  },

  getSummaryBySlug(slug: string): FolderSummaryRecord | undefined {
    return database
      .prepare(
        `
        ${folderSummaryCtes("folders.slug = ? AND folders.role = 'normal'")}
        SELECT ${FOLDER_SUMMARY_COLUMNS_SQL}
        FROM folder_summaries AS folders
        ${FOLDER_SUMMARY_AVATAR_JOIN_SQL}
        `
      )
      .get(slug) as FolderSummaryRecord | undefined;
  },

  upsert(input: UpsertFolderInput): FolderRecord {
    const sourceId = input.sourceId ?? primaryLocalSource().id;
    if (isImmichSource(sourceId)) throw new Error('Local indexing cannot overwrite Immich records.');
    const normalizedFolderPath = normalizePath(input.folderPath);
    const role = input.role ?? 'normal';
    const storyOwnerFolderId = input.storyOwnerFolderId ?? null;
    const carouselOwnerFolderId = input.carouselOwnerFolderId ?? null;
    database.prepare(
      `
      INSERT INTO folders (source_id, slug, name, folder_path, role, story_owner_folder_id, carousel_owner_folder_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id, folder_path) DO UPDATE SET
        slug = excluded.slug,
        name = excluded.name,
        role = excluded.role,
        story_owner_folder_id = excluded.story_owner_folder_id,
        carousel_owner_folder_id = excluded.carousel_owner_folder_id,
        updated_at = excluded.updated_at
      `
    ).run(sourceId, input.slug, input.name, normalizedFolderPath, role, storyOwnerFolderId, carouselOwnerFolderId, nowIso());

    return this.getByFolderPath(normalizedFolderPath, sourceId) as FolderRecord;
  },

  save(input: UpsertFolderInput): SaveFolderResult {
    const sourceId = input.sourceId ?? primaryLocalSource().id;
    if (isImmichSource(sourceId)) throw new Error('Local indexing cannot overwrite Immich records.');
    const normalizedFolderPath = normalizePath(input.folderPath);
    const existing = this.getByFolderPath(normalizedFolderPath, sourceId);
    const role = input.role ?? 'normal';
    const storyOwnerFolderId = input.storyOwnerFolderId ?? null;
    const carouselOwnerFolderId = input.carouselOwnerFolderId ?? null;

    if (
      existing &&
      existing.slug === input.slug &&
      existing.role === role &&
      existing.story_owner_folder_id === storyOwnerFolderId &&
      existing.carousel_owner_folder_id === carouselOwnerFolderId
    ) {
      return {
        folder: existing,
        wrote: false
      };
    }

    if (existing) {
      database
        .prepare('UPDATE folders SET slug = ?, role = ?, story_owner_folder_id = ?, carousel_owner_folder_id = ?, updated_at = ? WHERE id = ?')
        .run(input.slug, role, storyOwnerFolderId, carouselOwnerFolderId, nowIso(), existing.id);

      return {
        folder: this.getById(existing.id) as FolderRecord,
        wrote: true
      };
    }

    return {
      folder: this.upsert({
        ...input,
        folderPath: normalizedFolderPath
      }),
      wrote: true
    };
  },

  count(): number {
    return Number(
      (
        database
          .prepare(
            `
            SELECT COUNT(*) AS count
            FROM folders
            WHERE ${NORMAL_FOLDER_ROLE_SQL}
              AND (
                folders.source_id IN (${IMMICH_SOURCE_IDS_SQL}) OR EXISTS (
                  SELECT 1
                  FROM posts
                  WHERE posts.folder_id = folders.id AND posts.is_deleted = 0 AND posts.is_trashed = 0
                )
                OR EXISTS (
                  SELECT 1
                  FROM images
                  WHERE images.folder_id = folders.id AND ${VISIBLE_IMAGE_WHERE_UNSCOPED_SQL}
                )
              )
            `
          )
          .get() as { count: number }
      ).count
    );
  },

  setAvatar(folderId: number, imageId: number | null, source: FolderAvatarSource = 'auto'): void {
    database.prepare(
      'UPDATE folders SET avatar_image_id = ?, avatar_source = ?, updated_at = ? WHERE id = ? AND (avatar_image_id IS NOT ? OR avatar_source != ?)'
    ).run(
      imageId,
      source,
      nowIso(),
      folderId,
      imageId,
      source
    );
  },

  updateMetadata(slug: string, name: string, description: string | null): FolderRecord | undefined {
    database.prepare("UPDATE folders SET metadata_override = 1, name = ?, description = ?, updated_at = ? WHERE slug = ? AND role = 'normal'").run(
      name,
      description,
      nowIso(),
      slug
    );
    return this.getNormalBySlug(slug);
  },

  delete(id: number): void {
    if (isImmichSource(this.getById(id)?.source_id)) throw new Error('Immich folders are read-only. Manage the source in Settings.');
    database.prepare('DELETE FROM folders WHERE id = ?').run(id);
  },

  resolveAvatarSelection(folderId: number): { imageId: number | null; source: FolderAvatarSource } | null {
    const folder = this.getById(folderId);
    if (!folder) {
      return null;
    }

    if (folder.avatar_source === 'manual' && folder.avatar_image_id !== null) {
      const manualImage = imageRepository.getById(folder.avatar_image_id);
      const manualImageFolder = manualImage ? this.getById(manualImage.folder_id) : undefined;
      const belongsToFolder = manualImage?.folder_id === folderId || Boolean(manualImage && database.prepare('SELECT 1 FROM folder_media_memberships WHERE folder_id=? AND image_id=?').get(folderId,manualImage.id)) || (
        manualImageFolder?.role === 'carousel_source' &&
        manualImageFolder.carousel_owner_folder_id === folderId
      );
      if (
        manualImage &&
        belongsToFolder &&
        manualImage.is_deleted === 0 &&
        manualImage.is_trashed === 0
      ) {
        return {
          imageId: manualImage.id,
          source: 'manual'
        };
      }
    }

    const explicitCoverImageId = imageRepository.getExplicitCoverImageId(folderId);
    if (explicitCoverImageId !== null) {
      return {
        imageId: explicitCoverImageId,
        source: 'cover'
      };
    }

    return {
      imageId: imageRepository.getLatestFolderImageId(folderId),
      source: 'auto'
    };
  },

  syncAvatarSelection(folderId: number): void {
    const nextSelection = this.resolveAvatarSelection(folderId);
    if (!nextSelection) {
      return;
    }

    this.setAvatar(folderId, nextSelection.imageId, nextSelection.source);
  },

  listOwnedStoryFolders(ownerFolderId: number): FolderRecord[] {
    return database
      .prepare(
        `
        SELECT *
        FROM folders
        WHERE story_owner_folder_id = ?
          AND role IN ('story_root', 'story_capsule')
        ORDER BY
          CASE role
            WHEN 'story_root' THEN 0
            ELSE 1
          END,
          name COLLATE NOCASE ASC,
          folder_path COLLATE NOCASE ASC
        `
      )
      .all(ownerFolderId) as unknown as FolderRecord[];
  },

  getOwnedStoryFolderBySlug(ownerFolderId: number, slug: string): FolderRecord | undefined {
    return database
      .prepare(
        `
        SELECT *
        FROM folders
        WHERE story_owner_folder_id = ?
          AND slug = ?
          AND role IN ('story_root', 'story_capsule')
        `
      )
      .get(ownerFolderId, slug) as FolderRecord | undefined;
  },

  hasLegacyStoriesCandidates(): boolean {
    const row = database
      .prepare(
        `
        SELECT 1 AS found
        FROM folders
        WHERE
          LOWER(folder_path) = 'stories'
          OR LOWER(folder_path) LIKE '%/stories'
          OR LOWER(folder_path) LIKE 'stories/%'
          OR LOWER(folder_path) LIKE '%/stories/%'
        LIMIT 1
        `
      )
      .get() as { found: number } | undefined;

    return row?.found === 1;
  },

  hasLegacyCarouselsCandidates(): boolean {
    const row = database
      .prepare(
        `
        SELECT 1 AS found
        FROM folders
        WHERE
          LOWER(folder_path) = 'carousels'
          OR LOWER(folder_path) LIKE '%/carousels'
          OR LOWER(folder_path) LIKE 'carousels/%'
          OR LOWER(folder_path) LIKE '%/carousels/%'
        LIMIT 1
        `
      )
      .get() as { found: number } | undefined;

    return row?.found === 1;
  }
};

export const placeRepository = {
  list(): Array<PlaceRecord & { post_count: number }> {
    return database
      .prepare(
        `
        SELECT places.*, COUNT(posts.id) AS post_count
        FROM places
        INNER JOIN posts ON posts.place_id = places.id
        INNER JOIN folders ON folders.id = posts.folder_id
        WHERE ${VISIBLE_POST_WHERE_SQL}
        GROUP BY places.id
        ORDER BY post_count DESC, places.display_name COLLATE NOCASE ASC
        `
      )
      .all() as unknown as Array<PlaceRecord & { post_count: number }>;
  },

  getBySlug(slug: string): PlaceRecord | undefined {
    return database.prepare('SELECT * FROM places WHERE slug = ?').get(slug) as PlaceRecord | undefined;
  },

  getByGeonamesId(geonamesId: number): PlaceRecord | undefined {
    return database.prepare('SELECT * FROM places WHERE geonames_id = ? LIMIT 1').get(geonamesId) as PlaceRecord | undefined;
  },

  getAllSlugs(): string[] {
    return (database.prepare('SELECT slug FROM places').all() as Array<{ slug: string }>).map((row) => row.slug);
  },

  upsertCity(input: UpsertCityPlaceInput): PlaceRecord {
    const existing = this.getByGeonamesId(input.geonamesId);
    if (existing) {
      database
        .prepare(
          `
          UPDATE places
          SET
            display_name = ?,
            source_confidence = ?,
            latitude = ?,
            longitude = ?,
            city_name = ?,
            admin1_name = ?,
            country_name = ?,
            country_code = ?,
            updated_at = ?
          WHERE id = ?
          `
        )
        .run(
          input.displayName,
          input.confidence ?? null,
          input.latitude,
          input.longitude,
          input.cityName,
          input.admin1Name ?? null,
          input.countryName ?? input.countryCode ?? null,
          input.countryCode ?? null,
          nowIso(),
          existing.id
        );

      return this.getById(existing.id) as PlaceRecord;
    }

    database
      .prepare(
        `
        INSERT INTO places (
          slug, display_name, kind, source, source_confidence, provider, provider_place_id,
          latitude, longitude, city_name, admin1_name, country_name, country_code,
          geonames_id, is_approximate, updated_at
        )
        VALUES (?, ?, 'city', 'offline_city', ?, 'geonames', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
        `
      )
      .run(
        input.slug,
        input.displayName,
        input.confidence ?? null,
        String(input.geonamesId),
        input.latitude,
        input.longitude,
        input.cityName,
        input.admin1Name ?? null,
        input.countryName ?? input.countryCode ?? null,
        input.countryCode ?? null,
        input.geonamesId,
        nowIso()
      );

    return this.getByGeonamesId(input.geonamesId) as PlaceRecord;
  },

  getById(id: number): PlaceRecord | undefined {
    return database.prepare('SELECT * FROM places WHERE id = ?').get(id) as PlaceRecord | undefined;
  },

  countVisibleImages(placeId: number, mediaType?: MediaType): number {
    if (mediaType) {
      return Number(
        (
          database
            .prepare(
              `
              SELECT COUNT(DISTINCT posts.id) AS count
              FROM posts
              INNER JOIN folders ON folders.id = posts.folder_id
              INNER JOIN post_items pi ON pi.post_id = posts.id
              INNER JOIN images ON images.id = pi.image_id
              WHERE posts.place_id = ? AND ${VISIBLE_POST_WHERE_SQL} AND images.media_type = ?
              `
            )
            .get(placeId, mediaType) as { count: number }
        ).count
      );
    }
    return Number(
      (
        database
          .prepare(
            `
            SELECT COUNT(*) AS count
            FROM posts
            INNER JOIN folders ON folders.id = posts.folder_id
            WHERE posts.place_id = ? AND ${VISIBLE_POST_WHERE_SQL}
            `
          )
          .get(placeId) as { count: number }
      ).count
    );
  }
};

export const postRepository = {
  listCarouselSourceImages(sourceId = primaryLocalSource().id): Array<{
    postId: number;
    sourcePath: string;
    relativePath: string;
    fileSize: number;
    mtimeMs: number;
    extension: string;
  }> {
    return database.prepare(`
      SELECT posts.id AS postId, posts.source_path AS sourcePath,
        images.relative_path AS relativePath, images.file_size AS fileSize,
        images.mtime_ms AS mtimeMs, images.extension
      FROM post_items
      INNER JOIN posts ON posts.id = post_items.post_id
      INNER JOIN images ON images.id = post_items.image_id
      INNER JOIN folders AS source_folders ON source_folders.id = images.folder_id
      WHERE source_folders.role = 'carousel_source' AND images.is_deleted = 0 AND images.source_id = ?
    `).all(sourceId) as ReturnType<typeof this.listCarouselSourceImages>;
  },

  upsertPost(input: UpsertPostInput): PostRecord {
    const sourceId = folderSourceId(input.folderId);
    if (isImmichSource(sourceId)) throw new Error('Local indexing cannot overwrite Immich records.');
    const isDeleted = input.isDeleted ?? 0;
    const isTrashed = input.isTrashed ?? 0;
    const updatedAt = nowIso();

    const existingByMembership = input.existingPostId !== undefined ? this.findById(input.existingPostId) : undefined;
    const existingBySource = this.findBySourcePath(input.sourcePath, sourceId);
    const targetPost = existingByMembership ?? existingBySource;
    if (targetPost && targetPost.source_id !== sourceId) throw new Error('Post belongs to a different source.');

    if (targetPost) {
      database.prepare(
        `
        UPDATE posts
        SET folder_id = ?,
            place_id = ?,
            source_path = ?,
            post_type = ?,
            caption = CASE WHEN ? = 1 THEN ? ELSE caption END,
            companion_caption = CASE WHEN ? = 1 THEN ? ELSE companion_caption END,
            caption_edited_at = CASE WHEN ? = 1 THEN NULL ELSE caption_edited_at END,
            sort_timestamp = ?,
            taken_at = ?,
            taken_at_source = ?,
            is_deleted = ?,
            deleted_at = CASE WHEN ? = 1 THEN ? ELSE NULL END,
            updated_at = ?
        WHERE id = ?
        `
      ).run(
        input.folderId,
        input.placeId ?? null,
        input.sourcePath,
        input.postType,
        input.caption !== undefined ? 1 : 0,
        input.caption ?? null,
        input.companionCaption !== undefined ? 1 : 0,
        input.companionCaption ?? null,
        input.clearCaptionEdit ? 1 : 0,
        input.sortTimestamp,
        input.takenAt ?? null,
        input.takenAtSource ?? null,
        isDeleted,
        isDeleted,
        updatedAt,
        updatedAt,
        targetPost.id
      );
      return this.findById(targetPost.id)!;
    }

    const preferredIdAvailable = input.id !== undefined && !this.findById(input.id);
    if (preferredIdAvailable) {
      database.prepare(
        `
        INSERT INTO posts (
          id, folder_id, source_id, place_id, source_path, post_type, caption, sort_timestamp, taken_at, taken_at_source,
          is_deleted, deleted_at, is_trashed, trashed_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? = 1 THEN ? ELSE NULL END, ?, CASE WHEN ? = 1 THEN ? ELSE NULL END, ?)
        ON CONFLICT(source_id, source_path) DO UPDATE SET
          folder_id = excluded.folder_id,
          place_id = excluded.place_id,
          post_type = excluded.post_type,
          caption = COALESCE(excluded.caption, posts.caption),
          sort_timestamp = excluded.sort_timestamp,
          taken_at = excluded.taken_at,
          taken_at_source = excluded.taken_at_source,
          is_deleted = excluded.is_deleted,
          deleted_at = excluded.deleted_at,
          updated_at = excluded.updated_at
        `
      ).run(
        input.id!,
        input.folderId,
        sourceId,
        input.placeId ?? null,
        input.sourcePath,
        input.postType,
        input.caption ?? null,
        input.sortTimestamp,
        input.takenAt ?? null,
        input.takenAtSource ?? null,
        isDeleted,
        isDeleted,
        updatedAt,
        isTrashed,
        isTrashed,
        updatedAt,
        updatedAt
      );
    } else {
      database.prepare(
        `
        INSERT INTO posts (
          folder_id, source_id, place_id, source_path, post_type, caption, sort_timestamp, taken_at, taken_at_source,
          is_deleted, deleted_at, is_trashed, trashed_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? = 1 THEN ? ELSE NULL END, ?, CASE WHEN ? = 1 THEN ? ELSE NULL END, ?)
        ON CONFLICT(source_id, source_path) DO UPDATE SET
          folder_id = excluded.folder_id,
          place_id = excluded.place_id,
          post_type = excluded.post_type,
          caption = COALESCE(excluded.caption, posts.caption),
          sort_timestamp = excluded.sort_timestamp,
          taken_at = excluded.taken_at,
          taken_at_source = excluded.taken_at_source,
          is_deleted = excluded.is_deleted,
          deleted_at = excluded.deleted_at,
          updated_at = excluded.updated_at
        `
      ).run(
        input.folderId,
        sourceId,
        input.placeId ?? null,
        input.sourcePath,
        input.postType,
        input.caption ?? null,
        input.sortTimestamp,
        input.takenAt ?? null,
        input.takenAtSource ?? null,
        isDeleted,
        isDeleted,
        updatedAt,
        isTrashed,
        isTrashed,
        updatedAt,
        updatedAt
      );
    }

    const post = this.findBySourcePath(input.sourcePath, sourceId) as PostRecord;
    if (input.companionCaption !== undefined || input.clearCaptionEdit) {
      database.prepare(`UPDATE posts SET
        companion_caption = CASE WHEN ? = 1 THEN ? ELSE companion_caption END,
        caption_edited_at = CASE WHEN ? = 1 THEN NULL ELSE caption_edited_at END
        WHERE id = ?`).run(
        input.companionCaption !== undefined ? 1 : 0,
        input.companionCaption ?? null,
        input.clearCaptionEdit ? 1 : 0,
        post.id
      );
    }
    return this.findById(post.id)!;
  },

  setPostItems(postId: number, items: Array<{ imageId: number; position: number }>): void {
    database.exec('BEGIN IMMEDIATE');
    try {
      this.replacePostItems(postId, items);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  },

  upsertPostWithItems(input: UpsertPostInput, items: Array<{ imageId: number; position: number }>): PostRecord {
    database.exec('BEGIN IMMEDIATE');
    try {
      const post = this.upsertPost(input);
      this.replacePostItems(post.id, items);
      database.exec('COMMIT');
      return post;
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  },

  replacePostItems(postId: number, items: Array<{ imageId: number; position: number }>): void {
    database.prepare('DELETE FROM post_items WHERE post_id = ?').run(postId);
    const statement = database.prepare('INSERT INTO post_items (post_id, image_id, position) VALUES (?, ?, ?)');
    for (const item of items) {
      statement.run(postId, item.imageId, item.position);
    }
  },

  syncRepresentativePlaces(sourceId?: number): number {
    const updatedAt = nowIso();
    const result = database.prepare(
      `
      UPDATE posts
      SET
        place_id = (
          SELECT images.place_id
          FROM post_items
          INNER JOIN images ON images.id = post_items.image_id
          WHERE post_items.post_id = posts.id AND post_items.position = 1
        ),
        updated_at = ?
      WHERE source_id = COALESCE(?, source_id) AND EXISTS (
        SELECT 1
        FROM post_items
        WHERE post_items.post_id = posts.id AND post_items.position = 1
      )
        AND place_id IS NOT (
          SELECT images.place_id
          FROM post_items
          INNER JOIN images ON images.id = post_items.image_id
          WHERE post_items.post_id = posts.id AND post_items.position = 1
        )
      `
    ).run(updatedAt, sourceId ?? null);
    return Number(result.changes ?? 0);
  },

  findById(id: number): PostRecord | undefined {
    return database.prepare('SELECT * FROM posts WHERE id = ?').get(id) as PostRecord | undefined;
  },

  findBySourcePath(sourcePath: string, sourceId = primaryLocalSource().id): PostRecord | undefined {
    return database.prepare('SELECT * FROM posts WHERE source_id = ? AND source_path = ?').get(sourceId, sourcePath) as PostRecord | undefined;
  },

  findByImageId(imageId: number): PostRecord | undefined {
    const row = database.prepare('SELECT post_id FROM post_items WHERE image_id = ? LIMIT 1').get(imageId) as { post_id: number } | undefined;
    return row ? this.findById(row.post_id) : undefined;
  },

  findByExactImageIds(imageIds: number[]): PostRecord | undefined {
    if (imageIds.length === 0) return undefined;
    const uniqueImageIds = [...new Set(imageIds)];
    if (uniqueImageIds.length !== imageIds.length) return undefined;
    const placeholders = uniqueImageIds.map(() => '?').join(',');
    const matchingPosts = database
      .prepare(
        `
        SELECT post_id
        FROM post_items
        GROUP BY post_id
        HAVING COUNT(*) = ?
          AND SUM(CASE WHEN image_id IN (${placeholders}) THEN 1 ELSE 0 END) = ?
        LIMIT 2
        `
      )
      .all(uniqueImageIds.length, ...uniqueImageIds, uniqueImageIds.length) as Array<{ post_id: number }>;

    if (matchingPosts.length === 1) {
      return this.findById(matchingPosts[0].post_id);
    }
    return undefined;
  },

  findByUnambiguousImageMembership(imageIds: number[]): PostRecord | undefined {
    if (imageIds.length === 0) return undefined;
    const placeholders = imageIds.map(() => '?').join(',');
    const owners = database.prepare(
      `SELECT DISTINCT post_id FROM post_items WHERE image_id IN (${placeholders}) LIMIT 2`
    ).all(...imageIds) as Array<{ post_id: number }>;

    // New or modified slides may have no owner. Never merge multiple existing posts.
    return owners.length === 1 ? this.findById(owners[0].post_id) : undefined;
  },

  isExplicitFolderCover(postId: number): boolean {
    const row = database
      .prepare(
        `
        SELECT 1 AS found
        FROM posts
        INNER JOIN folders ON folders.id = posts.folder_id
        INNER JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
        INNER JOIN images ON images.id = post_items.image_id
        WHERE posts.id = ?
          AND folders.role = 'normal'
          AND images.source_id IN (${LOCAL_SOURCE_IDS_SQL})
          AND images.folder_id = posts.folder_id
          AND LOWER(images.filename) IN (${COVER_FILENAME_SQL})
        LIMIT 1
        `
      )
      .get(postId) as { found: number } | undefined;
    return row?.found === 1;
  },

  listImageRecords(postId: number): ImageRecord[] {
    return database.prepare(
      `SELECT images.*
       FROM post_items
       INNER JOIN posts ON posts.id = post_items.post_id
       INNER JOIN images ON images.id = post_items.image_id
       WHERE post_items.post_id = ?
       ORDER BY post_items.position ASC`
    ).all(postId) as unknown as ImageRecord[];
  },

  deletePostAndImages(postId: number): { id: number; folderSlug: string } | undefined {
    if (isImmichSource(this.findById(postId)?.source_id)) throw new Error('Immich media is read-only.');
    database.exec('BEGIN IMMEDIATE');
    try {
      const post = this.findById(postId);
      if (!post) {
        database.exec('ROLLBACK');
        return undefined;
      }

      const folder = folderRepository.getById(post.folder_id);
      const imageIds = this.listImageRecords(post.id).map((image) => image.id);
      const affectedAvatarFolderIds = new Set<number>([post.folder_id]);

      if (imageIds.length > 0) {
        const placeholders = imageIds.map(() => '?').join(', ');
        const avatarRows = database
          .prepare(`SELECT id FROM folders WHERE avatar_image_id IN (${placeholders})`)
          .all(...imageIds) as Array<{ id: number }>;
        for (const avatarRow of avatarRows) {
          affectedAvatarFolderIds.add(avatarRow.id);
        }

        database
          .prepare(`UPDATE folders SET avatar_image_id = NULL, avatar_source = 'auto', updated_at = ? WHERE avatar_image_id IN (${placeholders})`)
          .run(nowIso(), ...imageIds);
      }

      database.prepare('DELETE FROM likes WHERE post_id = ?').run(post.id);
      database.prepare('DELETE FROM collection_items WHERE post_id = ?').run(post.id);
      database.prepare('DELETE FROM post_items WHERE post_id = ?').run(post.id);
      database.prepare('DELETE FROM posts WHERE id = ?').run(post.id);
      const deleteImage = database.prepare('DELETE FROM images WHERE id = ?');
      for (const imageId of imageIds) {
        deleteImage.run(imageId);
      }

      for (const folderId of affectedAvatarFolderIds) {
        folderRepository.syncAvatarSelection(folderId);
      }

      database.exec('COMMIT');
      return { id: post.id, folderSlug: folder?.slug ?? '' };
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  },

  hydratePostItems(posts: FeedPost[]): FeedPost[] {
    if (posts.length === 0) {
      return posts;
    }

    const postIds = posts.map((p) => p.id);
    const placeholders = postIds.map(() => '?').join(', ');
    const rows = database
      .prepare(
        `
        SELECT
          pi.post_id AS postId,
          pi.position,
          img.id AS imageId,
          img.filename,
          img.width,
          img.height,
          img.media_type AS mediaType,
          img.duration_ms AS durationMs,
          img.is_animated AS isAnimated,
          img.thumbnail_path AS thumbnailUrl,
          img.preview_path AS previewUrl,
          img.relative_path AS relativePath,
          img.mime_type AS mimeType,
          img.file_size AS fileSize,
          img.playback_strategy AS playbackStrategy,
          img.video_delivery_policy AS videoDeliveryPolicy,
          img.exif_json AS exifJson
        FROM post_items pi
        JOIN images img ON pi.image_id = img.id
        WHERE pi.post_id IN (${placeholders})
        ORDER BY pi.post_id, pi.position ASC
        `
      )
      .all(...postIds) as Array<{
        postId: number;
        position: number;
        imageId: number;
        filename: string;
        width: number;
        height: number;
        mediaType: MediaType;
        durationMs: number | null;
        isAnimated: number | null;
        thumbnailUrl: string;
        previewUrl: string;
        relativePath: string;
        mimeType: string;
        fileSize: number;
        playbackStrategy: PlaybackStrategy | null;
        videoDeliveryPolicy: ImageRecord['video_delivery_policy'];
        exifJson: string | null;
      }>;

    const itemsByPostId = new Map<number, PostMediaItem[]>();
    for (const row of rows) {
      if (!itemsByPostId.has(row.postId)) {
        itemsByPostId.set(row.postId, []);
      }
      itemsByPostId.get(row.postId)!.push({
        imageId: row.imageId,
        position: row.position,
        filename: row.filename,
        width: row.width,
        height: row.height,
        mediaType: row.mediaType,
        durationMs: row.durationMs,
        isAnimated: row.isAnimated === 1,
        thumbnailUrl: row.thumbnailUrl,
        previewUrl: row.previewUrl,
        originalUrl: `/api/originals/${row.imageId}`,
        playbackStrategy: row.playbackStrategy,
        videoDeliveryPolicy: row.videoDeliveryPolicy,
        mimeType: row.mimeType,
        fileSize: row.fileSize,
        relativePath: row.relativePath,
        exif: row.exifJson && isValidJson(row.exifJson) ? JSON.parse(row.exifJson) : null
      });
    }

    for (const post of posts) {
      const items = itemsByPostId.get(post.id) ?? [];
      post.mediaItems = items;
      post.itemCount = items.length;
      post.postType = items.length > 1 ? 'carousel' : (post.postType || 'single');

      if (items.length > 0) {
        const first = items[0];
        post.filename = first.filename;
        post.width = first.width;
        post.height = first.height;
        post.mediaType = first.mediaType;
        post.durationMs = first.durationMs;
        post.isAnimated = first.isAnimated;
        post.thumbnailUrl = first.thumbnailUrl;
        post.previewUrl = first.previewUrl;
        (post as FeedPost & { fileSize?: number }).fileSize = first.fileSize;
      }
    }

    return posts;
  },

  listFeed(page: number, limit: number): FeedPost[] {
    const offset = (page - 1) * limit;
    const posts = database.prepare(
      `
      ${BASE_POST_SELECT_SQL}
      WHERE ${VISIBLE_POST_WHERE_SQL}
      ORDER BY posts.sort_timestamp DESC, posts.id DESC
      LIMIT ? OFFSET ?
      `
    ).all(limit, offset) as unknown as FeedPost[];

    return this.hydratePostItems(posts);
  },

  countFeed(): number {
    return Number(
      (database.prepare(`SELECT COUNT(*) AS count FROM posts WHERE ${VISIBLE_POST_WHERE_UNSCOPED_SQL}`).get() as { count: number }).count
    );
  },

  hasVisiblePosts(): boolean {
    return Boolean(database.prepare(`SELECT 1 FROM posts JOIN folders ON folders.id = posts.folder_id WHERE ${VISIBLE_POST_WHERE_SQL} LIMIT 1`).get());
  },

  hasVisibleLocalPosts(): boolean {
    return Boolean(database.prepare(`
      SELECT 1 FROM posts
      INNER JOIN folders ON folders.id = posts.folder_id
      WHERE posts.source_id IN (${LOCAL_SOURCE_IDS_SQL}) AND ${VISIBLE_POST_WHERE_SQL}
      LIMIT 1
    `).get());
  },

  countVisibleMediaAssets(): number {
    return Number((database.prepare(
      `SELECT COUNT(*) AS count
       FROM post_items
       INNER JOIN posts ON posts.id = post_items.post_id
       WHERE posts.is_deleted = 0
         AND posts.is_trashed = 0
         AND posts.folder_id IN (${NORMAL_FOLDER_ID_SUBQUERY_SQL})`
    ).get() as { count: number }).count);
  },

  countVisibleCarousels(): number {
    return Number((database.prepare(
      `SELECT COUNT(*) AS count FROM posts WHERE ${VISIBLE_POST_WHERE_UNSCOPED_SQL} AND post_type = 'carousel'`
    ).get() as { count: number }).count);
  },

  countVisibleSingleVideos(): number {
    return Number((database.prepare(
      `SELECT COUNT(*) AS count
       FROM posts
       INNER JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
       INNER JOIN images ON images.id = post_items.image_id
       WHERE posts.is_deleted = 0
         AND posts.is_trashed = 0
         AND posts.folder_id IN (${NORMAL_FOLDER_ID_SUBQUERY_SQL})
         AND posts.post_type = 'single'
         AND images.media_type = 'video'`
    ).get() as { count: number }).count);
  },

  listVisibleByFolder(
    folderId: number,
    page: number,
    limit: number,
    order: FolderImageOrder = 'newest',
    mediaType?: MediaType
  ): FeedPost[] {
    const offset = (page - 1) * limit;
    const orderBySql = getQualifiedFolderPostOrderSql(order);
    const mediaTypeClause = mediaType ? ' AND images.media_type = ?' : '';
    const posts = database.prepare(
      `
      ${BASE_POST_SELECT_SQL}
      WHERE ${POST_FOLDER_MEMBERSHIP_SQL} AND ${VISIBLE_POST_WHERE_SQL}${mediaTypeClause}
      ORDER BY ${orderBySql}
      LIMIT ? OFFSET ?
      `
    ).all(...(mediaType ? [folderId, folderId, mediaType, limit, offset] : [folderId, folderId, limit, offset])) as unknown as FeedPost[];

    return this.hydratePostItems(posts);
  },

  countVisibleByFolder(folderId: number, mediaType?: MediaType): number {
    const mediaTypeClause = mediaType ? ' AND images.media_type = ?' : '';
    return Number(
      (
        database
          .prepare(
            `
            SELECT COUNT(*) AS count
            FROM posts
            INNER JOIN folders ON folders.id = posts.folder_id
            JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
            JOIN images ON images.id = post_items.image_id
            WHERE ${POST_FOLDER_MEMBERSHIP_SQL} AND ${VISIBLE_POST_WHERE_SQL}${mediaTypeClause}
            `
          )
          .get(...(mediaType ? [folderId, folderId, mediaType] : [folderId, folderId])) as { count: number }
      ).count
    );
  },

  listRecentCandidates(offset: number, limit: number): FeedPost[] {
    const posts = database.prepare(
      `
      ${BASE_POST_SELECT_SQL}
      WHERE ${VISIBLE_POST_WHERE_SQL}
      ORDER BY ${EFFECTIVE_FEED_TIME_SQL} DESC, posts.sort_timestamp DESC, posts.id DESC
      LIMIT ? OFFSET ?
      `
    ).all(limit, offset) as unknown as FeedPost[];

    return this.hydratePostItems(posts);
  },

  countRediscover(cutoffTimestamp: number): number {
    return Number(
      (
        database
          .prepare(`SELECT COUNT(*) AS count FROM posts WHERE ${VISIBLE_POST_WHERE_UNSCOPED_SQL} AND ${EFFECTIVE_FEED_TIME_SQL} <= ?`)
          .get(cutoffTimestamp) as { count: number }
      ).count
    );
  },

  listRediscoverCandidates(offset: number, limit: number, cutoffTimestamp: number): FeedPost[] {
    const posts = database.prepare(
      `
      ${BASE_POST_SELECT_SQL}
      LEFT JOIN likes ON likes.post_id = posts.id
      WHERE ${VISIBLE_POST_WHERE_SQL} AND ${EFFECTIVE_FEED_TIME_SQL} <= ?
      ORDER BY
        CASE WHEN likes.post_id IS NULL THEN 0 ELSE 1 END DESC,
        ${EFFECTIVE_FEED_TIME_SQL} DESC,
        posts.sort_timestamp DESC,
        posts.id DESC
      LIMIT ? OFFSET ?
      `
    ).all(cutoffTimestamp, limit, offset) as unknown as FeedPost[];

    return this.hydratePostItems(posts);
  },

  listRandom(page: number, limit: number, seed: number): FeedPost[] {
    const offset = (page - 1) * limit;
    const posts = database.prepare(
      `
      ${BASE_POST_SELECT_SQL}
      WHERE ${VISIBLE_POST_WHERE_SQL}
      ORDER BY ABS(((posts.id * 1103515245) + (? * 1013904223)) % 2147483647), posts.id DESC
      LIMIT ? OFFSET ?
      `
    ).all(seed, limit, offset) as unknown as FeedPost[];

    return this.hydratePostItems(posts);
  },

  countVisibleVideos(): number {
    return Number(
      (
        database
          .prepare(`SELECT COUNT(*) AS count ${REEL_CANDIDATE_ID_FROM_SQL} WHERE ${REEL_CANDIDATE_WHERE_SQL}`)
          .get() as { count: number }
      ).count
    );
  },

  listRecentVideos(offset: number, limit: number): ReelCandidate[] {
    const posts = database.prepare(
      `
      ${REEL_CANDIDATE_SELECT_SQL}
      FROM posts
      ${REEL_CANDIDATE_JOINS_SQL}
      WHERE ${REEL_CANDIDATE_WHERE_SQL}
      ORDER BY posts.sort_timestamp DESC, posts.id DESC
      LIMIT ? OFFSET ?
      `
    ).all(limit, offset) as unknown as ReelCandidate[];

    return this.hydratePostItems(posts) as ReelCandidate[];
  },

  listRecentVideosAfter(sortTimestamp: number, id: number, limit: number): ReelCandidate[] {
    const posts = database.prepare(
      `
      ${REEL_CANDIDATE_SELECT_SQL}
      FROM posts
      ${REEL_CANDIDATE_JOINS_SQL}
      WHERE ${REEL_CANDIDATE_WHERE_SQL}
        AND (
          posts.sort_timestamp < ?
          OR (posts.sort_timestamp = ? AND posts.id < ?)
        )
      ORDER BY posts.sort_timestamp DESC, posts.id DESC
      LIMIT ?
      `
    ).all(sortTimestamp, sortTimestamp, id, limit) as unknown as ReelCandidate[];

    return this.hydratePostItems(posts) as ReelCandidate[];
  },

  listRandomVideos(offset: number, limit: number, seed: number): ReelCandidate[] {
    const posts = database.prepare(
      `
      ${REEL_CANDIDATE_SELECT_SQL}
      FROM posts
      ${REEL_CANDIDATE_JOINS_SQL}
      WHERE ${REEL_CANDIDATE_WHERE_SQL}
      ORDER BY ${REEL_RANDOM_ORDER_SQL}
      LIMIT ? OFFSET ?
      `
    ).all(seed, limit, offset) as unknown as ReelCandidate[];

    return this.hydratePostItems(posts) as ReelCandidate[];
  },

  listRecommendedVideoCandidates(seed: number, folderSlugs: string[] = []): ReelCandidate[] {
    const candidateBranches: string[] = [];
    const parameters: Array<number | string> = [];

    candidateBranches.push(`
      SELECT id FROM (
        SELECT posts.id
        ${REEL_CANDIDATE_ID_FROM_SQL}
        WHERE ${REEL_CANDIDATE_WHERE_SQL}
        ORDER BY posts.sort_timestamp DESC, posts.id DESC
        LIMIT ?
      )
    `);
    parameters.push(REEL_RECOMMENDED_WINDOW_SLICES.recent);

    if (folderSlugs.length > 0) {
      const placeholders = folderSlugs.map(() => '?').join(', ');
      candidateBranches.push(`
        SELECT id FROM (
          SELECT posts.id
          ${REEL_CANDIDATE_ID_FROM_SQL}
          WHERE ${REEL_CANDIDATE_WHERE_SQL}
            AND (folders.slug IN (${placeholders}) OR EXISTS (SELECT 1 FROM folder_media_memberships JOIN folders AS affinity_folders ON affinity_folders.id=folder_media_memberships.folder_id WHERE image_id=images.id AND affinity_folders.slug IN (${placeholders})))
          ORDER BY posts.sort_timestamp DESC, posts.id DESC
          LIMIT ?
        )
      `);
      parameters.push(...folderSlugs, ...folderSlugs, REEL_RECOMMENDED_WINDOW_SLICES.affinity);
    }

    candidateBranches.push(`
      SELECT id FROM (
        SELECT posts.id
        ${REEL_CANDIDATE_ID_LIKED_FROM_SQL}
        WHERE ${REEL_CANDIDATE_WHERE_SQL}
        ORDER BY likes.created_at DESC, posts.id DESC
        LIMIT ?
      )
    `);
    parameters.push(REEL_RECOMMENDED_WINDOW_SLICES.liked);

    candidateBranches.push(`
      SELECT id FROM (
        SELECT posts.id
        ${REEL_CANDIDATE_ID_FROM_SQL}
        WHERE ${REEL_CANDIDATE_WHERE_SQL}
        ORDER BY ${REEL_RANDOM_ORDER_SQL}
        LIMIT ?
      )
    `);
    parameters.push(seed, REEL_RECOMMENDED_WINDOW_SLICES.discovery);
    parameters.push(REEL_RECOMMENDED_WINDOW_SIZE);

    const posts = database.prepare(
      `
      WITH candidate_ids(id) AS (
        ${candidateBranches.join('\n        UNION\n')}
      )
      ${REEL_CANDIDATE_SELECT_SQL}
      FROM posts
      JOIN candidate_ids ON candidate_ids.id = posts.id
      ${REEL_CANDIDATE_JOINS_SQL}
      WHERE ${REEL_CANDIDATE_WHERE_SQL}
      ORDER BY posts.sort_timestamp DESC, posts.id DESC
      LIMIT ?
      `
    ).all(...parameters) as unknown as ReelCandidate[];

    return this.hydratePostItems(posts) as ReelCandidate[];
  },

  listVisibleSearch(query: string, page: number, limit: number): FeedPost[] {
    const mediaSearch = buildMediaSearchSql(query);
    if (!mediaSearch) {
      return [];
    }

    const offset = (page - 1) * limit;
    const posts = database.prepare(
      `
      SELECT
        base_posts.*
      FROM (
        SELECT
          posts.id AS postId,
          MAX(${mediaSearch.rankSql}) AS searchRank
        FROM posts
        INNER JOIN folders ON folders.id = posts.folder_id
        JOIN post_items ON post_items.post_id = posts.id
        JOIN images ON images.id = post_items.image_id
        WHERE ${VISIBLE_POST_WHERE_SQL} AND ${mediaSearch.whereSql}
        GROUP BY posts.id
      ) AS search_matches
      JOIN (
        ${BASE_POST_SELECT_SQL}
      ) AS base_posts ON base_posts.id = search_matches.postId
      ORDER BY search_matches.searchRank DESC, base_posts.sortTimestamp DESC, base_posts.id DESC
      LIMIT ? OFFSET ?
      `
    ).all(...mediaSearch.rankParams, ...mediaSearch.whereParams, limit, offset) as unknown as FeedPost[];

    return this.hydratePostItems(posts);
  },

  countVisibleSearch(query: string): number {
    const mediaSearch = buildMediaSearchSql(query);
    if (!mediaSearch) {
      return 0;
    }

    return Number(
      (
        database
          .prepare(
            `
            SELECT COUNT(DISTINCT posts.id) AS count
            FROM posts
            INNER JOIN folders ON folders.id = posts.folder_id
            JOIN post_items ON post_items.post_id = posts.id
            JOIN images ON images.id = post_items.image_id
            WHERE ${VISIBLE_POST_WHERE_SQL} AND ${mediaSearch.whereSql}
            `
          )
          .get(...mediaSearch.whereParams) as { count: number }
      ).count
    );
  },

  countByMonthDayKeys(monthDayKeys: string[], maxYearExclusive: number): number {
    if (monthDayKeys.length === 0) {
      return 0;
    }

    const placeholders = monthDayKeys.map(() => '?').join(', ');
    return Number(
      (
        database
          .prepare(
            `
            SELECT COUNT(*) AS count
            FROM posts
            WHERE ${VISIBLE_POST_WHERE_UNSCOPED_SQL}
              AND strftime('%m-%d', ${EFFECTIVE_FEED_TIME_SQL} / 1000, 'unixepoch', 'localtime') IN (${placeholders})
              AND CAST(strftime('%Y', ${EFFECTIVE_FEED_TIME_SQL} / 1000, 'unixepoch', 'localtime') AS INTEGER) < ?
            `
          )
          .get(...monthDayKeys, maxYearExclusive) as { count: number }
      ).count
    );
  },

  listByMonthDayKeys(monthDayKeys: string[], maxYearExclusive: number, page: number, limit: number): FeedPost[] {
    if (monthDayKeys.length === 0) {
      return [];
    }

    const offset = (page - 1) * limit;
    const placeholders = monthDayKeys.map(() => '?').join(', ');

    const posts = database.prepare(
      `
      ${BASE_POST_SELECT_SQL}
      WHERE ${VISIBLE_POST_WHERE_SQL}
        AND strftime('%m-%d', ${EFFECTIVE_FEED_TIME_SQL} / 1000, 'unixepoch', 'localtime') IN (${placeholders})
        AND CAST(strftime('%Y', ${EFFECTIVE_FEED_TIME_SQL} / 1000, 'unixepoch', 'localtime') AS INTEGER) < ?
      ORDER BY ${EFFECTIVE_FEED_TIME_SQL} DESC, posts.sort_timestamp DESC, posts.id DESC
      LIMIT ? OFFSET ?
      `
    ).all(...monthDayKeys, maxYearExclusive, limit, offset) as unknown as FeedPost[];

    return this.hydratePostItems(posts);
  },

  countByEffectiveTimeRange(startTimestamp: number, endTimestamp: number): number {
    return Number(
      (
        database
          .prepare(
            `
            SELECT COUNT(*) AS count
            FROM posts
            WHERE ${VISIBLE_POST_WHERE_UNSCOPED_SQL}
              AND ${EFFECTIVE_FEED_TIME_SQL} BETWEEN ? AND ?
            `
          )
          .get(startTimestamp, endTimestamp) as { count: number }
      ).count
    );
  },

  listByEffectiveTimeRange(startTimestamp: number, endTimestamp: number, page: number, limit: number): FeedPost[] {
    const offset = (page - 1) * limit;

    const posts = database.prepare(
      `
      ${BASE_POST_SELECT_SQL}
      WHERE ${VISIBLE_POST_WHERE_SQL}
        AND ${EFFECTIVE_FEED_TIME_SQL} BETWEEN ? AND ?
      ORDER BY ${EFFECTIVE_FEED_TIME_SQL} DESC, posts.sort_timestamp DESC, posts.id DESC
      LIMIT ? OFFSET ?
      `
    ).all(startTimestamp, endTimestamp, limit, offset) as unknown as FeedPost[];

    return this.hydratePostItems(posts);
  },

  listPlacePosts(placeId: number, page: number, limit: number): FeedPost[] {
    const offset = (page - 1) * limit;
    const posts = database.prepare(
      `
      ${BASE_POST_SELECT_SQL}
      WHERE posts.place_id = ? AND ${VISIBLE_POST_WHERE_SQL}
      ORDER BY posts.sort_timestamp DESC, posts.id DESC
      LIMIT ? OFFSET ?
      `
    ).all(placeId, limit, offset) as unknown as FeedPost[];

    return this.hydratePostItems(posts);
  },

  listTrashed(page: number, limit: number): TrashPost[] {
    const offset = (page - 1) * limit;
    const posts = database.prepare(
      `
      SELECT
        posts.id,
    ${POST_SOURCE_COLUMNS_SQL},
        posts.folder_id AS folderId,
        folders.slug AS folderSlug,
        folders.name AS folderName,
        folders.folder_path AS folderPath,
        images.filename,
        posts.caption AS caption,
        posts.post_type AS postType,
        posts.source_path AS sourcePath,
        images.width,
        images.height,
        images.media_type AS mediaType,
        images.duration_ms AS durationMs,
        images.is_animated AS isAnimated,
        images.thumbnail_path AS thumbnailUrl,
        images.preview_path AS previewUrl,
        images.playback_strategy AS playbackStrategy,
        images.video_delivery_policy AS videoDeliveryPolicy,
        posts.sort_timestamp AS sortTimestamp,
        posts.taken_at AS takenAt,
        ${POST_SAVED_SELECT_SQL},
        posts.trashed_at AS trashedAt,
        places.id AS placeId,
        places.slug AS placeSlug,
        places.display_name AS placeName,
        places.kind AS placeKind,
        places.is_approximate AS placeIsApproximate
      FROM posts
      INNER JOIN folders ON folders.id = posts.folder_id
      JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
      JOIN images ON images.id = post_items.image_id
      LEFT JOIN places ON places.id = posts.place_id
      WHERE posts.is_deleted = 0 AND posts.is_trashed = 1 AND ${SOURCE_FOLDER_VISIBLE_SQL}
      ORDER BY posts.trashed_at DESC, posts.id DESC
      LIMIT ? OFFSET ?
      `
    ).all(limit, offset) as unknown as TrashPost[];

    return this.hydratePostItems(posts) as TrashPost[];
  },

  countTrashed(): number {
    return Number(
      (database.prepare(`SELECT COUNT(*) AS count FROM posts JOIN folders ON folders.id=posts.folder_id WHERE posts.is_deleted = 0 AND posts.is_trashed = 1 AND ${SOURCE_FOLDER_VISIBLE_SQL}`).get() as { count: number }).count
    );
  },

  getPostDetail(
    id: number,
    folderImageOrder: FolderImageOrder = 'newest',
    browsingFolderId?: number
  ): PostDetail | undefined {
    const resolvedId = id;
    const nextComparisonSql = folderImageOrder === 'oldest'
      ? '(sort_timestamp > ? OR (sort_timestamp = ? AND id > ?))'
      : '(sort_timestamp < ? OR (sort_timestamp = ? AND id < ?))';
    const previousComparisonSql = folderImageOrder === 'oldest'
      ? '(sort_timestamp < ? OR (sort_timestamp = ? AND id < ?))'
      : '(sort_timestamp > ? OR (sort_timestamp = ? AND id > ?))';
    const nextOrderSql = getUnscopedFolderPostOrderSql(folderImageOrder);
    const previousOrderSql = getUnscopedFolderPostOrderSql(folderImageOrder === 'oldest' ? 'newest' : 'oldest');

    const detailRow = database.prepare(
      `
      SELECT
        posts.id,
    ${POST_SOURCE_COLUMNS_SQL},
        posts.folder_id AS folderId,
        folders.slug AS folderSlug,
        folders.name AS folderName,
        folders.folder_path AS folderPath,
        folders.avatar_image_id AS folderAvatarImageId,
        images.filename,
        posts.caption AS caption,
        posts.post_type AS postType,
        posts.source_path AS sourcePath,
        images.width,
        images.height,
        images.media_type AS mediaType,
        images.duration_ms AS durationMs,
        images.is_animated AS isAnimated,
        images.relative_path AS relativePath,
        images.mime_type AS mimeType,
        images.file_size AS fileSize,
        images.thumbnail_path AS thumbnailUrl,
        images.preview_path AS previewUrl,
        images.playback_strategy AS playbackStrategy,
        images.video_delivery_policy AS videoDeliveryPolicy,
        images.exif_json AS exifJson,
        images.absolute_path AS originalUrl,
        posts.sort_timestamp AS sortTimestamp,
        posts.taken_at AS takenAt,
        ${POST_SAVED_SELECT_SQL},
        places.id AS placeId,
        places.slug AS placeSlug,
        places.display_name AS placeName,
        places.kind AS placeKind,
        places.is_approximate AS placeIsApproximate
      FROM posts
      INNER JOIN folders ON folders.id = posts.folder_id
      JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
      JOIN images ON images.id = post_items.image_id
      LEFT JOIN places ON places.id = posts.place_id
      WHERE posts.id = ? AND posts.is_deleted = 0 AND posts.is_trashed = 0 AND ${NORMAL_FOLDER_ROLE_SQL}
      `
    ).get(resolvedId) as (Omit<PostDetail, 'nextPostId' | 'previousPostId' | 'nextImageId' | 'previousImageId' | 'exif' | 'mediaItems' | 'itemCount'> & { originalUrl: string; exifJson: string | null }) | undefined;

    if (!detailRow) {
      return undefined;
    }

    const hydratedPosts = this.hydratePostItems([detailRow as unknown as FeedPost]);
    const hydratedPost = hydratedPosts[0];

    const navigationWhere = browsingFolderId === undefined ? 'folder_id = ?' : POST_FOLDER_MEMBERSHIP_SQL;
    const navigationParameters = browsingFolderId === undefined ? [hydratedPost.folderId] : [browsingFolderId, browsingFolderId];

    const next = database.prepare(
      `
      SELECT id
      FROM posts
      WHERE ${navigationWhere} AND ${VISIBLE_POST_WHERE_UNSCOPED_SQL}
        AND ${nextComparisonSql}
      ORDER BY ${nextOrderSql}
      LIMIT 1
      `
    ).get(...navigationParameters, hydratedPost.sortTimestamp, hydratedPost.sortTimestamp, hydratedPost.id) as { id: number } | undefined;

    const previous = database.prepare(
      `
      SELECT id
      FROM posts
      WHERE ${navigationWhere} AND ${VISIBLE_POST_WHERE_UNSCOPED_SQL}
        AND ${previousComparisonSql}
      ORDER BY ${previousOrderSql}
      LIMIT 1
      `
    ).get(...navigationParameters, hydratedPost.sortTimestamp, hydratedPost.sortTimestamp, hydratedPost.id) as { id: number } | undefined;

    const nextPostId = next?.id ?? null;
    const previousPostId = previous?.id ?? null;

    return {
      ...hydratedPost,
      folderAvatarImageId: detailRow.folderAvatarImageId,
      relativePath: detailRow.relativePath,
      mimeType: detailRow.mimeType,
      fileSize: detailRow.fileSize,
      exif: detailRow.exifJson && isValidJson(detailRow.exifJson) ? JSON.parse(detailRow.exifJson) : null,
      originalUrl: detailRow.originalUrl,
      playbackStrategy: detailRow.playbackStrategy,
      videoDeliveryPolicy: detailRow.videoDeliveryPolicy,
      nextPostId,
      previousPostId,
      nextImageId: nextPostId,
      previousImageId: previousPostId
    } as PostDetail;
  },

  updateCaption(id: number, caption: string | null): PostDetail | undefined {
    const resolvedId = id;
    database.prepare('UPDATE posts SET caption = ?, caption_edited_at = ?, updated_at = ? WHERE id = ?').run(caption, nowIso(), nowIso(), resolvedId);
    return this.getPostDetail(resolvedId);
  },

  softDeletePost(id: number): void {
    const deletedAt = nowIso();
    database.prepare('UPDATE posts SET is_deleted = 1, deleted_at = COALESCE(deleted_at, ?), updated_at = ? WHERE id = ?').run(deletedAt, deletedAt, id);
  },

  softDeleteMissingByFolder(folderId: number, activeSourcePaths: string[], postType?: PostType): number {
    const rows = postType
      ? (database.prepare('SELECT source_path FROM posts WHERE folder_id = ? AND post_type = ? AND is_deleted = 0').all(folderId, postType) as Array<{ source_path: string }>)
      : (database.prepare(`SELECT source_path FROM posts WHERE source_id IN (${LOCAL_SOURCE_IDS_SQL}) AND folder_id = ? AND is_deleted = 0`).all(folderId) as Array<{ source_path: string }>);
    const active = new Set(activeSourcePaths);
    let removedCount = 0;

    for (const row of rows) {
      if (!active.has(row.source_path)) {
        this.softDeletePostBySourcePath(row.source_path, folderSourceId(folderId));
        removedCount += 1;
      }
    }

    return removedCount;
  },

  softDeleteMissingReservedCarousels(
    folderId: number,
    carouselsRootPath: string,
    activeSourcePaths: string[],
    preservedPostIds: ReadonlySet<number> = new Set<number>()
  ): number {
    const normalizedPrefix = `${normalizePath(carouselsRootPath)}/`;
    const rows = database
      .prepare(`SELECT id, source_path FROM posts WHERE source_id IN (${LOCAL_SOURCE_IDS_SQL}) AND folder_id = ? AND is_deleted = 0 AND substr(source_path, 1, length(?)) = ?`)
      .all(folderId, normalizedPrefix, normalizedPrefix) as Array<{ id: number; source_path: string }>;
    const active = new Set(activeSourcePaths.map((sourcePath) => normalizePath(sourcePath)));
    let removedCount = 0;

    for (const row of rows) {
      if (!active.has(normalizePath(row.source_path)) && !preservedPostIds.has(row.id)) {
        this.softDeletePostBySourcePath(row.source_path, folderSourceId(folderId));
        removedCount += 1;
      }
    }

    return removedCount;
  },

  softDeleteReservedCarouselsForLegacyMode(sourceId = primaryLocalSource().id, preservedPaths: string[] = []): number {
    const deletedAt = nowIso();
    const result = database.prepare(`
      UPDATE posts
      SET is_deleted = 1,
          deleted_at = COALESCE(deleted_at, ?),
          updated_at = ?
      WHERE source_id = ? AND is_deleted = 0
        AND NOT EXISTS (
          SELECT 1 FROM json_each(?) AS preserved
          WHERE posts.source_path = preserved.value
            OR substr(posts.source_path, 1, length(preserved.value) + 1) = preserved.value || '/'
        )
        AND EXISTS (
          SELECT 1
          FROM folders
          WHERE folders.id = posts.folder_id
            AND LOWER(posts.source_path) LIKE LOWER(folders.folder_path || '/carousels/%')
        )
    `).run(deletedAt, deletedAt, sourceId, JSON.stringify(preservedPaths));

    return Number(result.changes ?? 0);
  },

  softDeletePostBySourcePath(sourcePath: string, sourceId = primaryLocalSource().id): void {
    const deletedAt = nowIso();
    database.prepare('UPDATE posts SET is_deleted = 1, deleted_at = COALESCE(deleted_at, ?), updated_at = ? WHERE source_id = ? AND source_path = ?').run(deletedAt, deletedAt, sourceId, sourcePath);
  },

  restorePost(id: number): void {
    database.prepare('UPDATE posts SET is_deleted = 0, deleted_at = NULL, updated_at = ? WHERE id = ?').run(nowIso(), id);
  },

  trashPost(id: number, trashedAt = nowIso()): boolean {
    if (isImmichSource(this.findById(id)?.source_id)) throw new Error('Immich media is read-only.');
    const resolvedId = id;
    const now = nowIso();
    const result = database
      .prepare(
        `
        UPDATE posts
        SET is_trashed = 1, trashed_at = ?, updated_at = ?
        WHERE id = ? AND is_deleted = 0 AND is_trashed = 0
        `
      )
      .run(trashedAt, now, resolvedId);

    if (Number(result.changes ?? 0) > 0) {
      database.prepare(
        `
        UPDATE images
        SET is_trashed = 1, trashed_at = ?, updated_at = ?
        WHERE id IN (SELECT image_id FROM post_items WHERE post_id = ?)
        `
      ).run(trashedAt, now, resolvedId);
      return true;
    }
    return false;
  },

  restoreTrashedPost(id: number): boolean {
    if (isImmichSource(this.findById(id)?.source_id)) throw new Error('Immich media is read-only.');
    const resolvedId = id;
    const now = nowIso();
    const result = database
      .prepare(
        `
        UPDATE posts
        SET is_trashed = 0, trashed_at = NULL, updated_at = ?
        WHERE id = ? AND is_deleted = 0 AND is_trashed = 1
        `
      )
      .run(now, resolvedId);

    if (Number(result.changes ?? 0) > 0) {
      database.prepare(
        `
        UPDATE images
        SET is_trashed = 0, trashed_at = NULL, updated_at = ?
        WHERE id IN (SELECT image_id FROM post_items WHERE post_id = ?)
        `
      ).run(now, resolvedId);
      return true;
    }
    return false;
  },

  deletePost(id: number): { id: number; folderSlug: string } | undefined {
    if (isImmichSource(this.findById(id)?.source_id)) throw new Error('Immich media is read-only.');
    const post = this.findById(id);
    if (!post) {
      return undefined;
    }

    const folder = folderRepository.getById(post.folder_id);
    database.prepare('DELETE FROM posts WHERE id = ?').run(post.id);
    return {
      id: post.id,
      folderSlug: folder?.slug ?? ''
    };
  },

  countAll(): number {
    return Number((database.prepare('SELECT COUNT(*) AS count FROM posts').get() as { count: number }).count);
  },

  countCarousels(): number {
    return Number((database.prepare("SELECT COUNT(*) AS count FROM posts WHERE post_type = 'carousel' AND is_deleted = 0 AND is_trashed = 0").get() as { count: number }).count);
  }
};

export const imageRepository = {
  hasIndexedAssets(sourceId: number): boolean {
    return Boolean(database.prepare('SELECT 1 FROM images WHERE source_id = ? AND is_deleted = 0 LIMIT 1').get(sourceId));
  },

  getByRelativePath(relativePath: string, sourceId = primaryLocalSource().id): ImageRecord | undefined {
    return database.prepare('SELECT * FROM images WHERE source_id = ? AND relative_path = ?').get(sourceId, relativePath) as ImageRecord | undefined;
  },

  getById(id: number): ImageRecord | undefined {
    return database.prepare('SELECT * FROM images WHERE id = ?').get(id) as ImageRecord | undefined;
  },

  getByThumbnailPath(thumbnailPath: string): ImageRecord | undefined {
    return database.prepare('SELECT * FROM images WHERE thumbnail_path = ?').get(thumbnailPath) as ImageRecord | undefined;
  },

  getByPreviewPath(previewPath: string): ImageRecord | undefined {
    return database.prepare('SELECT * FROM images WHERE preview_path = ?').get(previewPath) as ImageRecord | undefined;
  },

  listDerivativeReferences(): Array<Pick<ImageRecord, 'thumbnail_path' | 'preview_path' | 'is_deleted' | 'deleted_at'>> {
    return database
      .prepare(`SELECT thumbnail_path, preview_path, is_deleted, deleted_at FROM images WHERE source_id IN (${LOCAL_SOURCE_IDS_SQL})`)
      .all() as Array<Pick<ImageRecord, 'thumbnail_path' | 'preview_path' | 'is_deleted' | 'deleted_at'>>;
  },

  upsert(input: UpsertImageInput): ImageRecord {
    const sourceId = folderSourceId(input.folderId);
    if (isImmichSource(sourceId)) throw new Error('Local indexing cannot overwrite Immich records.');
    database.prepare(
      `
      INSERT INTO images (
        folder_id, source_id, asset_key, filename, extension, relative_path, absolute_path, file_size, width, height, display_orientation,
        media_type, mime_type, duration_ms, is_animated, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, taken_at, taken_at_source, exif_json,
        thumbnail_path, preview_path, playback_strategy, caption, companion_caption, video_delivery_policy, video_metadata_json,
        is_deleted, deleted_at, is_trashed, trashed_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 0, NULL, ?)
      ON CONFLICT(source_id, relative_path) DO UPDATE SET
        folder_id = excluded.folder_id,
        asset_key = COALESCE(images.asset_key, excluded.asset_key),
        filename = excluded.filename,
        extension = excluded.extension,
        absolute_path = excluded.absolute_path,
        file_size = excluded.file_size,
        width = excluded.width,
        height = excluded.height,
        display_orientation = excluded.display_orientation,
        media_type = excluded.media_type,
        mime_type = excluded.mime_type,
        duration_ms = excluded.duration_ms,
        is_animated = excluded.is_animated,
        checksum_or_fingerprint = excluded.checksum_or_fingerprint,
        mtime_ms = excluded.mtime_ms,
        sort_timestamp = excluded.sort_timestamp,
        taken_at = excluded.taken_at,
        taken_at_source = excluded.taken_at_source,
        caption = CASE WHEN ? = 1 THEN excluded.caption ELSE images.caption END,
        companion_caption = excluded.companion_caption,
        exif_json = excluded.exif_json,
        thumbnail_path = excluded.thumbnail_path,
        preview_path = excluded.preview_path,
        playback_strategy = excluded.playback_strategy,
        video_delivery_policy = CASE WHEN excluded.media_type = 'video'
          THEN COALESCE(images.video_delivery_policy, excluded.video_delivery_policy) END,
        video_metadata_json = excluded.video_metadata_json,
        is_deleted = 0,
        deleted_at = NULL,
        updated_at = excluded.updated_at
      `
    ).run(
      input.folderId,
      sourceId,
      input.assetKey ?? null,
      input.filename,
      input.extension,
      input.relativePath,
      input.absolutePath,
      input.fileSize,
      input.width,
      input.height,
      input.displayOrientation ?? null,
      input.mediaType,
      input.mimeType,
      input.durationMs,
      serializeAnimatedFlag(input.isAnimated),
      input.fingerprint,
      input.mtimeMs,
      input.firstSeenAt,
      input.sortTimestamp,
      input.takenAt,
      input.takenAtSource,
      input.exifJson,
      input.thumbnailPath,
      input.previewPath,
      input.playbackStrategy ?? 'preview',
      input.caption ?? null,
      input.companionCaption ?? null,
      input.mediaType === 'video' ? appConfig.videoDeliveryMode : null,
      input.videoMetadataJson ?? null,
      nowIso(),
      input.caption !== undefined ? 1 : 0
    );

    const folder = folderRepository.getById(input.folderId);
    const isNormalPostAsset = folder?.role === 'normal' && !COVER_FILENAMES.includes(input.filename.toLocaleLowerCase() as typeof COVER_FILENAMES[number]);

    const record = this.getByRelativePath(input.relativePath, sourceId) as ImageRecord;
    if (record && isNormalPostAsset) {
      const existingPost = postRepository.findByImageId(record.id) ?? postRepository.findBySourcePath(input.relativePath, sourceId);
      postRepository.upsertPostWithItems({
        existingPostId: existingPost?.id,
        id: existingPost ? undefined : record.id,
        folderId: input.folderId,
        placeId: record.place_id,
        postType: 'single',
        sourcePath: input.relativePath,
        caption: input.caption !== undefined ? input.caption : (existingPost ? existingPost.caption : record.caption),
        companionCaption: input.companionCaption,
        clearCaptionEdit: input.caption !== undefined,
        takenAt: input.takenAt ?? null,
        takenAtSource: input.takenAtSource ?? null,
        sortTimestamp: input.sortTimestamp,
        isDeleted: 0,
        isTrashed: 0
      }, [{ imageId: record.id, position: 1 }]);
    }

    return record;
  },

  refreshIndexed(input: RefreshIndexedImageInput): ImageRecord {
    const sourceId = folderSourceId(input.folderId);
    if (isImmichSource(sourceId)) throw new Error('Local indexing cannot overwrite Immich records.');
    database.prepare(
      `
      UPDATE images
      SET
        folder_id = ?,
        asset_key = COALESCE(asset_key, ?),
        filename = ?,
        extension = ?,
        absolute_path = ?,
        file_size = ?,
        width = ?,
        height = ?,
        display_orientation = ?,
        media_type = ?,
        mime_type = ?,
        duration_ms = ?,
        is_animated = ?,
        checksum_or_fingerprint = ?,
        mtime_ms = ?,
        sort_timestamp = COALESCE(?, sort_timestamp),
        taken_at = ?,
        taken_at_source = ?,
        caption = CASE WHEN ? = 1 THEN ? ELSE caption END,
        companion_caption = CASE WHEN ? = 1 THEN ? ELSE companion_caption END,
        exif_json = ?,
        thumbnail_path = ?,
        preview_path = ?,
        playback_strategy = ?,
        video_metadata_json = CASE WHEN ? = 'video' THEN COALESCE(?, video_metadata_json) END,
        is_deleted = 0,
        deleted_at = NULL,
        updated_at = ?
      WHERE source_id = ? AND relative_path = ?
      `
    ).run(
      input.folderId,
      input.assetKey ?? null,
      input.filename,
      input.extension,
      input.absolutePath,
      input.fileSize,
      input.width,
      input.height,
      input.displayOrientation ?? null,
      input.mediaType,
      input.mimeType,
      input.durationMs,
      serializeAnimatedFlag(input.isAnimated),
      input.fingerprint,
      input.mtimeMs,
      input.sortTimestamp ?? null,
      input.takenAt,
      input.takenAtSource,
      input.caption !== undefined ? 1 : 0,
      input.caption ?? null,
      input.companionCaption !== undefined ? 1 : 0,
      input.companionCaption ?? null,
      input.exifJson,
      input.thumbnailPath,
      input.previewPath,
      input.playbackStrategy ?? 'preview',
      input.mediaType,
      input.videoMetadataJson ?? null,
      nowIso(),
      sourceId,
      input.relativePath
    );

    const folder = folderRepository.getById(input.folderId);
    const isNormalPostAsset = folder?.role === 'normal' && !COVER_FILENAMES.includes(input.filename.toLocaleLowerCase() as typeof COVER_FILENAMES[number]);

    const record = this.getByRelativePath(input.relativePath, sourceId) as ImageRecord;
    if (record && isNormalPostAsset) {
      const existingPost = postRepository.findByImageId(record.id) ?? postRepository.findBySourcePath(input.relativePath, sourceId);
      postRepository.upsertPostWithItems({
        existingPostId: existingPost?.id,
        id: existingPost ? undefined : record.id,
        folderId: input.folderId,
        placeId: record.place_id,
        postType: 'single',
        sourcePath: input.relativePath,
        caption: input.caption !== undefined ? input.caption : (existingPost ? existingPost.caption : record.caption),
        companionCaption: input.companionCaption,
        clearCaptionEdit: input.caption !== undefined,
        takenAt: input.takenAt ?? null,
        takenAtSource: input.takenAtSource ?? null,
        sortTimestamp: input.sortTimestamp ?? record.sort_timestamp,
        isDeleted: 0,
        isTrashed: 0
      }, [{ imageId: record.id, position: 1 }]);
    }

    return record;
  },

  markDeleted(relativePath: string, sourceId = primaryLocalSource().id): void {
    const deletedAt = nowIso();
    database
      .prepare(`UPDATE images SET is_deleted = 1, deleted_at = COALESCE(deleted_at, ?), updated_at = ? WHERE source_id = ? AND relative_path = ?`)
      .run(deletedAt, deletedAt, sourceId, relativePath);
    database
      .prepare(`UPDATE posts SET is_deleted = 1, deleted_at = COALESCE(deleted_at, ?), updated_at = ? WHERE source_id = ? AND source_path = ?`)
      .run(deletedAt, deletedAt, sourceId, relativePath);
  },

  markFolderImagesDeleted(folderId: number, activeRelativePaths: string[]): number {
    const rows = database.prepare(`SELECT relative_path FROM images WHERE source_id IN (${LOCAL_SOURCE_IDS_SQL}) AND folder_id = ? AND is_deleted = 0`).all(folderId) as Array<{ relative_path: string }>;
    const active = new Set(activeRelativePaths);
    let removedCount = 0;

    for (const row of rows) {
      if (!active.has(row.relative_path)) {
        this.markDeleted(row.relative_path, folderSourceId(folderId));
        removedCount += 1;
      }
    }

    return removedCount;
  },

  markAllDeletedByFolder(folderId: number, postType?: PostType): number {
    const deletedAt = nowIso();
    const result = database
      .prepare(`UPDATE images SET is_deleted = 1, deleted_at = COALESCE(deleted_at, ?), updated_at = ? WHERE source_id IN (${LOCAL_SOURCE_IDS_SQL}) AND folder_id = ? AND is_deleted = 0`)
      .run(deletedAt, deletedAt, folderId);
    if (postType) {
      database
        .prepare('UPDATE posts SET is_deleted = 1, deleted_at = COALESCE(deleted_at, ?), updated_at = ? WHERE folder_id = ? AND post_type = ? AND is_deleted = 0')
        .run(deletedAt, deletedAt, folderId, postType);
    } else {
      database
        .prepare(`UPDATE posts SET is_deleted = 1, deleted_at = COALESCE(deleted_at, ?), updated_at = ? WHERE source_id IN (${LOCAL_SOURCE_IDS_SQL}) AND folder_id = ? AND is_deleted = 0`)
        .run(deletedAt, deletedAt, folderId);
    }
    return Number(result.changes ?? 0);
  },

  reactivate(relativePath: string, sourceId = primaryLocalSource().id): void {
    const timestamp = nowIso();
    database.prepare(`UPDATE images SET is_deleted = 0, deleted_at = NULL, updated_at = ? WHERE source_id = ? AND relative_path = ?`).run(timestamp, sourceId, relativePath);
    database.prepare(`UPDATE posts SET is_deleted = 0, deleted_at = NULL, updated_at = ? WHERE source_id = ? AND source_path = ?`).run(timestamp, sourceId, relativePath);
  },

  countByMediaType(mediaType?: MediaType): number {
    if (mediaType) {
      return Number(
        (
          database
            .prepare(`SELECT COUNT(*) AS count FROM images WHERE ${VISIBLE_IMAGE_WHERE_UNSCOPED_SQL} AND media_type = ?`)
            .get(mediaType) as { count: number }
        ).count
      );
    }
    return Number(
      (
        database
          .prepare(`SELECT COUNT(*) AS count FROM images WHERE ${VISIBLE_IMAGE_WHERE_UNSCOPED_SQL}`)
          .get() as { count: number }
      ).count
    );
  },

  updateAssetKey(id: number, assetKey: string): void {
    database.prepare('UPDATE images SET asset_key = ?, updated_at = ? WHERE id = ?').run(assetKey, nowIso(), id);
  },

  updateDerivativePaths(id: number, thumbnailPath: string, previewPath: string): void {
    database
      .prepare('UPDATE images SET thumbnail_path = ?, preview_path = ?, updated_at = ? WHERE id = ?')
      .run(thumbnailPath, previewPath, nowIso(), id);
  },

  updateCaption(id: number, caption: string | null): void {
    database.prepare('UPDATE images SET caption = ?, updated_at = ? WHERE id = ?').run(caption, nowIso(), id);
    const post = postRepository.findByImageId(id);
    if (post) {
      postRepository.updateCaption(post.id, caption);
    }
  },

  assignPlace(id: number, placeId: number | null): void {
    const updatedAt = nowIso();
    database.exec('BEGIN IMMEDIATE');
    try {
      database.prepare('UPDATE images SET place_id = ?, updated_at = ? WHERE id = ?').run(placeId, updatedAt, id);
      database.prepare(
        `
        UPDATE posts
        SET place_id = ?, updated_at = ?
        WHERE id IN (
          SELECT post_id
          FROM post_items
          WHERE image_id = ? AND position = 1
        )
        `
      ).run(placeId, updatedAt, id);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  },

  reconcileMove(input: ReconcileImageMoveInput): ImageRecord {
    if (isImmichSource(this.getById(input.id)?.source_id)) throw new Error('Local indexing cannot overwrite Immich records.');
    database.prepare(
      `
      UPDATE images
      SET
        folder_id = ?,
        filename = ?,
        extension = ?,
        relative_path = ?,
        absolute_path = ?,
        file_size = ?,
        width = ?,
        height = ?,
        display_orientation = ?,
        media_type = ?,
        mime_type = ?,
        duration_ms = ?,
        is_animated = ?,
        checksum_or_fingerprint = ?,
        mtime_ms = ?,
        sort_timestamp = COALESCE(?, sort_timestamp),
        taken_at = ?,
        taken_at_source = ?,
        caption = CASE WHEN ? = 1 THEN ? ELSE caption END,
        companion_caption = CASE WHEN ? = 1 THEN ? ELSE companion_caption END,
        exif_json = ?,
        playback_strategy = ?,
        video_metadata_json = ?,
        is_deleted = 0,
        deleted_at = NULL,
        updated_at = ?
      WHERE id = ?
      `
    ).run(
      input.folderId,
      input.filename,
      input.extension,
      input.relativePath,
      input.absolutePath,
      input.fileSize,
      input.width,
      input.height,
      input.displayOrientation ?? null,
      input.mediaType,
      input.mimeType,
      input.durationMs,
      serializeAnimatedFlag(input.isAnimated),
      input.fingerprint,
      input.mtimeMs,
      input.sortTimestamp ?? null,
      input.takenAt,
      input.takenAtSource,
      input.caption !== undefined ? 1 : 0,
      input.caption ?? null,
      input.companionCaption !== undefined ? 1 : 0,
      input.companionCaption ?? null,
      input.exifJson,
      input.playbackStrategy ?? 'preview',
      input.videoMetadataJson ?? null,
      nowIso(),
      input.id
    );

    const record = this.getById(input.id) as ImageRecord;
    const folder = folderRepository.getById(input.folderId);
    const isNormalPostAsset =
      folder?.role === 'normal' &&
      !COVER_FILENAMES.includes(input.filename.toLocaleLowerCase() as typeof COVER_FILENAMES[number]);
    if (isNormalPostAsset) {
      const existingPost = postRepository.findByImageId(record.id) ?? postRepository.findBySourcePath(input.relativePath, record.source_id);
      postRepository.upsertPostWithItems({
        existingPostId: existingPost?.id,
        id: existingPost ? undefined : record.id,
        folderId: input.folderId,
        placeId: record.place_id,
        postType: 'single',
        sourcePath: input.relativePath,
        caption: input.caption !== undefined ? input.caption : (existingPost ? existingPost.caption : record.caption),
        companionCaption: input.companionCaption,
        clearCaptionEdit: input.caption !== undefined,
        takenAt: input.takenAt,
        takenAtSource: input.takenAtSource,
        sortTimestamp: input.sortTimestamp ?? (existingPost?.sort_timestamp ?? record.sort_timestamp),
        isDeleted: 0,
        isTrashed: existingPost?.is_trashed ?? 0
      }, [{ imageId: record.id, position: 1 }]);
    }

    return record;
  },

  moveToTrash(id: number, trashedAt = nowIso()): boolean {
    return postRepository.trashPost(id, trashedAt);
  },

  restoreFromTrash(id: number): boolean {
    return postRepository.restoreTrashedPost(id);
  },

  deleteById(id: number): boolean {
    if (isImmichSource(this.getById(id)?.source_id)) throw new Error('Immich media is read-only.');

    // A folder can use the image as its avatar, and the foreign key on
    // `folders.avatar_image_id` refuses the delete while that reference is
    // there. The reference is cleared first, and the folder picks a new
    // avatar once the image is gone.
    const avatarFolderIds = (
      database.prepare('SELECT id FROM folders WHERE avatar_image_id = ?').all(id) as Array<{ id: number }>
    ).map((folder) => folder.id);

    if (avatarFolderIds.length > 0) {
      database
        .prepare("UPDATE folders SET avatar_image_id = NULL, avatar_source = 'auto', updated_at = ? WHERE avatar_image_id = ?")
        .run(nowIso(), id);
    }

    const postRes = postRepository.deletePost(id);
    const result = database.prepare('DELETE FROM images WHERE id = ?').run(id);

    for (const folderId of avatarFolderIds) {
      folderRepository.syncAvatarSelection(folderId);
    }

    return Number(result.changes ?? 0) > 0 || postRes !== undefined;
  },

  listFeed(page: number, limit: number): FeedImage[] {
    return postRepository.listFeed(page, limit);
  },

  countFeed(): number {
    return postRepository.countFeed();
  },

  countVisibleMediaAssets(): number {
    return postRepository.countVisibleMediaAssets();
  },

  countVisibleCarousels(): number {
    return postRepository.countVisibleCarousels();
  },

  countVisibleSingleVideos(): number {
    return postRepository.countVisibleSingleVideos();
  },

  countVisibleSearch(query: string): number {
    return postRepository.countVisibleSearch(query);
  },

  listRecentCandidates(offset: number, limit: number): FeedImage[] {
    return postRepository.listRecentCandidates(offset, limit);
  },

  countRediscover(cutoffTimestamp: number): number {
    return postRepository.countRediscover(cutoffTimestamp);
  },

  listRediscoverCandidates(offset: number, limit: number, cutoffTimestamp: number): FeedImage[] {
    return postRepository.listRediscoverCandidates(offset, limit, cutoffTimestamp);
  },

  listRandom(page: number, limit: number, seed: number): FeedImage[] {
    return postRepository.listRandom(page, limit, seed);
  },

  countVisibleVideos(): number {
    return postRepository.countVisibleVideos();
  },

  listRecentVideos(offset: number, limit: number): ReelCandidate[] {
    return postRepository.listRecentVideos(offset, limit);
  },

  listRecentVideosAfter(sortTimestamp: number, id: number, limit: number): ReelCandidate[] {
    return postRepository.listRecentVideosAfter(sortTimestamp, id, limit);
  },

  listRandomVideos(offset: number, limit: number, seed: number): ReelCandidate[] {
    return postRepository.listRandomVideos(offset, limit, seed);
  },

  listRecommendedVideoCandidates(seed: number, folderSlugs: string[] = []): ReelCandidate[] {
    return postRepository.listRecommendedVideoCandidates(seed, folderSlugs);
  },

  listVisibleSearch(query: string, page: number, limit: number): FeedImage[] {
    return postRepository.listVisibleSearch(query, page, limit);
  },

  countByMonthDayKeys(monthDayKeys: string[], maxYearExclusive: number): number {
    return postRepository.countByMonthDayKeys(monthDayKeys, maxYearExclusive);
  },

  listByMonthDayKeys(monthDayKeys: string[], maxYearExclusive: number, page: number, limit: number): FeedImage[] {
    return postRepository.listByMonthDayKeys(monthDayKeys, maxYearExclusive, page, limit);
  },

  countByEffectiveTimeRange(startTimestamp: number, endTimestamp: number): number {
    return postRepository.countByEffectiveTimeRange(startTimestamp, endTimestamp);
  },

  listByEffectiveTimeRange(startTimestamp: number, endTimestamp: number, page: number, limit: number): FeedImage[] {
    return postRepository.listByEffectiveTimeRange(startTimestamp, endTimestamp, page, limit);
  },

  listFolderImages(
    folderId: number,
    page: number,
    limit: number,
    mediaType?: MediaType,
    order: FolderImageOrder = 'newest'
  ): FeedImage[] {
    return postRepository.listVisibleByFolder(folderId, page, limit, order, mediaType);
  },

  listPlaceImages(placeId: number, page: number, limit: number, mediaType?: MediaType): FeedImage[] {
    const posts = postRepository.listPlacePosts(placeId, page, limit);
    if (mediaType) {
      return posts.filter((p) => p.mediaType === mediaType);
    }
    return posts;
  },

  listStoryFolderImages(folderId: number, page: number, limit: number, mediaType?: MediaType): FeedImage[] {
    const offset = (page - 1) * limit;
    const mediaTypeClause = mediaType ? ' AND images.media_type = ?' : '';
    return database.prepare(
      `
      SELECT
        images.id,
        images.folder_id AS folderId,
        folders.slug AS folderSlug,
        folders.name AS folderName,
        folders.folder_path AS folderPath,
        images.filename,
        images.caption AS caption,
        images.width,
        images.height,
        images.media_type AS mediaType,
        images.duration_ms AS durationMs,
        images.is_animated AS isAnimated,
        images.thumbnail_path AS thumbnailUrl,
        images.preview_path AS previewUrl,
        images.file_size AS fileSize,
        images.playback_strategy AS playbackStrategy,
        images.video_delivery_policy AS videoDeliveryPolicy,
        images.sort_timestamp AS sortTimestamp,
        images.taken_at AS takenAt,
        0 AS isSaved,
        places.id AS placeId,
        places.slug AS placeSlug,
        places.display_name AS placeName,
        places.kind AS placeKind,
        places.is_approximate AS placeIsApproximate
      FROM images
      INNER JOIN folders ON folders.id = images.folder_id
      LEFT JOIN places ON places.id = images.place_id
      WHERE images.folder_id = ? AND ${STORY_IMAGE_WHERE_SQL}${mediaTypeClause}
      ORDER BY images.sort_timestamp DESC, images.id DESC
      LIMIT ? OFFSET ?
      `
    ).all(...(mediaType ? [folderId, mediaType, limit, offset] : [folderId, limit, offset])) as unknown as FeedImage[];
  },

  listStoryCapsuleImagesByOwnerFolder(ownerFolderId: number, page: number, limit: number, mediaType?: MediaType): FeedImage[] {
    const offset = (page - 1) * limit;
    const mediaTypeClause = mediaType ? ' AND images.media_type = ?' : '';
    return database.prepare(
      `
      SELECT
        images.id,
        images.folder_id AS folderId,
        folders.slug AS folderSlug,
        folders.name AS folderName,
        folders.folder_path AS folderPath,
        images.filename,
        images.caption AS caption,
        images.width,
        images.height,
        images.media_type AS mediaType,
        images.duration_ms AS durationMs,
        images.is_animated AS isAnimated,
        images.thumbnail_path AS thumbnailUrl,
        images.preview_path AS previewUrl,
        images.file_size AS fileSize,
        images.playback_strategy AS playbackStrategy,
        images.video_delivery_policy AS videoDeliveryPolicy,
        images.sort_timestamp AS sortTimestamp,
        images.taken_at AS takenAt,
        0 AS isSaved,
        places.id AS placeId,
        places.slug AS placeSlug,
        places.display_name AS placeName,
        places.kind AS placeKind,
        places.is_approximate AS placeIsApproximate
      FROM images
      INNER JOIN folders ON folders.id = images.folder_id
      LEFT JOIN places ON places.id = images.place_id
      WHERE folders.story_owner_folder_id = ?
        AND folders.role = 'story_capsule'
        AND ${STORY_IMAGE_WHERE_SQL}${mediaTypeClause}
      ORDER BY ${EFFECTIVE_IMAGE_FEED_TIME_SQL} DESC, images.sort_timestamp DESC, images.id DESC
      LIMIT ? OFFSET ?
      `
    ).all(...(mediaType ? [ownerFolderId, mediaType, limit, offset] : [ownerFolderId, limit, offset])) as unknown as FeedImage[];
  },

  listTrashed(page: number, limit: number): TrashImage[] {
    return postRepository.listTrashed(page, limit);
  },

  countTrashed(): number {
    return postRepository.countTrashed();
  },

  countByFolder(folderId: number, mediaType?: MediaType): number {
    const mediaTypeClause = mediaType ? ' AND media_type = ?' : '';
    return Number(
      (
        database
          .prepare(`SELECT COUNT(*) AS count FROM images WHERE source_id IN (${LOCAL_SOURCE_IDS_SQL}) AND folder_id = ? AND is_deleted = 0${mediaTypeClause}`)
          .get(...(mediaType ? [folderId, mediaType] : [folderId])) as { count: number }
      ).count
    );
  },

  countVisibleByFolder(folderId: number, mediaType?: MediaType): number {
    return postRepository.countVisibleByFolder(folderId, mediaType);
  },

  countStoryMediaByFolder(folderId: number, mediaType?: MediaType): number {
    const mediaTypeClause = mediaType ? ' AND media_type = ?' : '';
    return Number(
      (
        database
          .prepare(`SELECT COUNT(*) AS count FROM images WHERE folder_id = ? AND ${STORY_IMAGE_WHERE_UNSCOPED_SQL}${mediaTypeClause}`)
          .get(...(mediaType ? [folderId, mediaType] : [folderId])) as { count: number }
      ).count
    );
  },

  countStoryCapsuleMediaByOwnerFolder(ownerFolderId: number, mediaType?: MediaType): number {
    const mediaTypeClause = mediaType ? ' AND images.media_type = ?' : '';
    return Number(
      (
        database
          .prepare(
            `
            SELECT COUNT(*) AS count
            FROM images
            INNER JOIN folders ON folders.id = images.folder_id
            WHERE folders.story_owner_folder_id = ?
              AND folders.role = 'story_capsule'
              AND ${STORY_IMAGE_WHERE_SQL}${mediaTypeClause}
            `
          )
          .get(...(mediaType ? [ownerFolderId, mediaType] : [ownerFolderId])) as { count: number }
      ).count
    );
  },

  listActiveByFolder(folderId: number): ImageRecord[] {
    return database
      .prepare(`SELECT * FROM images WHERE source_id IN (${LOCAL_SOURCE_IDS_SQL}) AND folder_id = ? AND is_deleted = 0 ORDER BY id ASC`)
      .all(folderId) as unknown as ImageRecord[];
  },

  listForFolderDeletion(folderId: number): ImageRecord[] {
    return database
      .prepare('SELECT * FROM images WHERE folder_id = ? ORDER BY id ASC')
      .all(folderId) as unknown as ImageRecord[];
  },

  listActive(sourceId?: number): ImageRecord[] {
    return database
      .prepare(`SELECT * FROM images WHERE source_id IN (${LOCAL_SOURCE_IDS_SQL}) AND source_id = COALESCE(?, source_id) AND is_deleted = 0 ORDER BY folder_id ASC, sort_timestamp DESC, id DESC`)
      .all(sourceId ?? null) as unknown as ImageRecord[];
  },

  refreshAbsolutePathsForGalleryRoot(galleryRoot: string, sourceId = primaryLocalSource().id): number {
    const rows = database
      .prepare(`SELECT id, relative_path, absolute_path FROM images WHERE source_id = ? AND is_deleted = 0 ORDER BY id ASC`)
      .all(sourceId) as Array<Pick<ImageRecord, 'id' | 'relative_path' | 'absolute_path'>>;
    const updates = rows.flatMap((row) => {
      const nextAbsolutePath = safeJoin(galleryRoot, row.relative_path);
      return normalizePath(row.absolute_path) === normalizePath(nextAbsolutePath)
        ? []
        : [{ id: row.id, absolutePath: nextAbsolutePath }];
    });

    if (updates.length === 0) {
      return 0;
    }

    const update = database.prepare('UPDATE images SET absolute_path = ?, updated_at = ? WHERE id = ?');
    const updatedAt = nowIso();
    let refreshed = 0;

    // Relocation may update thousands of rows. Commit once, and leave all paths
    // unchanged if any update or the final commit fails.
    database.exec('BEGIN IMMEDIATE');
    try {
      for (const row of updates) {
        const result = update.run(row.absolutePath, updatedAt, row.id);
        refreshed += Number(result.changes ?? 0);
      }
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }

    return refreshed;
  },

  listByIdRange(afterId: number, limit: number): ImageRecord[] {
    return database
      .prepare(`SELECT * FROM images WHERE source_id IN (${LOCAL_SOURCE_IDS_SQL}) AND id > ? ORDER BY id ASC LIMIT ?`)
      .all(afterId, limit) as unknown as ImageRecord[];
  },

  listWithExifForPlaceRebuild(afterId: number, limit: number): ImageRecord[] {
    return database
      .prepare(
        `
        SELECT *
        FROM images
        WHERE id > ? AND is_deleted = 0 AND exif_json IS NOT NULL
        ORDER BY id ASC
        LIMIT ?
        `
      )
      .all(afterId, limit) as unknown as ImageRecord[];
  },

  countAll(): number {
    return Number((database.prepare(`SELECT COUNT(*) AS count FROM images WHERE source_id IN (${LOCAL_SOURCE_IDS_SQL})`).get() as { count: number }).count);
  },

  countUpToId(id: number): number {
    return Number((database.prepare(`SELECT COUNT(*) AS count FROM images WHERE source_id IN (${LOCAL_SOURCE_IDS_SQL}) AND id <= ?`).get(id) as { count: number }).count);
  },

  countMissingAssetKeys(): number {
    return Number(
      (database.prepare(`SELECT COUNT(*) AS count FROM images WHERE source_id IN (${LOCAL_SOURCE_IDS_SQL}) AND (asset_key IS NULL OR asset_key = \'\')`).get() as { count: number }).count
    );
  },

  countPendingDerivativeMigrationRows(): number {
    return Number(
      (
        database
          .prepare(
            `
            SELECT COUNT(*) AS count
            FROM images
            WHERE source_id IN (${LOCAL_SOURCE_IDS_SQL}) AND (asset_key IS NULL
              OR TRIM(asset_key) = ''
              OR LOWER(thumbnail_path) != LOWER(SUBSTR(TRIM(asset_key), 1, 2) || '/' || LOWER(TRIM(asset_key)) || '.webp')
              OR LOWER(preview_path) != LOWER(
                SUBSTR(TRIM(asset_key), 1, 2)
                || '/'
                || LOWER(TRIM(asset_key))
                || CASE WHEN media_type = 'video' THEN '.mp4' ELSE '.webp' END
              ))
            `
          )
          .get() as { count: number }
      ).count
    );
  },

  countMissingTimestampMetadataByFolder(folderId: number): number {
    return Number(
      (
        database
          .prepare(
            `SELECT COUNT(*) AS count FROM images WHERE source_id IN (${LOCAL_SOURCE_IDS_SQL}) AND folder_id = ? AND is_deleted = 0 AND (taken_at IS NULL OR taken_at_source IS NULL)`
          )
          .get(folderId) as { count: number }
      ).count
    );
  },

  countMissingPlaybackStrategyByFolder(folderId: number): number {
    return Number(
      (
        database
          .prepare(
            `SELECT COUNT(*) AS count FROM images WHERE source_id IN (${LOCAL_SOURCE_IDS_SQL}) AND folder_id = ? AND is_deleted = 0 AND media_type = 'video' AND (playback_strategy IS NULL OR playback_strategy = '')`
          )
          .get(folderId) as { count: number }
      ).count
    );
  },

  countByTakenAtSource(source: TakenAtSource): number {
    return Number(
      (
        database
          .prepare(`SELECT COUNT(*) AS count FROM images WHERE ${VISIBLE_IMAGE_WHERE_UNSCOPED_SQL} AND taken_at_source = ?`)
          .get(source) as { count: number }
      ).count
    );
  },

  getLatestFolderImageId(folderId: number): number | null {
    const row = database.prepare(
      `SELECT pi.image_id
       FROM posts p
       JOIN post_items pi ON pi.post_id = p.id AND pi.position = 1
       WHERE (p.folder_id = ? OR EXISTS (SELECT 1 FROM folder_media_memberships WHERE image_id=pi.image_id AND folder_id=?)) AND p.is_deleted = 0 AND p.is_trashed = 0
       ORDER BY p.sort_timestamp DESC, p.id DESC LIMIT 1`
    ).get(folderId,folderId) as { image_id: number } | undefined;
    if (row) return row.image_id;

    const imgRow = database.prepare(
      `SELECT id FROM images WHERE folder_id = ? AND ${VISIBLE_IMAGE_WHERE_UNSCOPED_SQL} ORDER BY sort_timestamp DESC, id DESC LIMIT 1`
    ).get(folderId) as { id: number } | undefined;
    return imgRow?.id ?? null;
  },

  getLatestStoryImageId(folderId: number): number | null {
    const row = database.prepare(
      `SELECT id FROM images WHERE folder_id = ? AND ${STORY_IMAGE_WHERE_UNSCOPED_SQL} ORDER BY sort_timestamp DESC, id DESC LIMIT 1`
    ).get(folderId) as { id: number } | undefined;
    return row?.id ?? null;
  },

  getLatestEffectiveTimestampByFolder(folderId: number): number | null {
    const row = database.prepare(
      `SELECT MAX(COALESCE(taken_at, sort_timestamp)) AS latestTimestamp FROM images WHERE folder_id = ? AND ${STORY_IMAGE_WHERE_UNSCOPED_SQL}`
    ).get(folderId) as { latestTimestamp: number | null } | undefined;
    return row?.latestTimestamp ?? null;
  },

  getExplicitCoverImageId(folderId: number): number | null {
    const row = database.prepare(
      `
      SELECT id
      FROM images
      WHERE folder_id = ?
        AND is_deleted = 0
        AND is_trashed = 0
        AND LOWER(filename) IN (${COVER_FILENAME_SQL})
      ORDER BY
        CASE LOWER(filename)
          WHEN 'cover.jpg' THEN 1
          WHEN 'cover.jpeg' THEN 2
          WHEN 'cover.png' THEN 3
          WHEN 'cover.webp' THEN 4
          WHEN 'cover.avif' THEN 5
          WHEN 'cover.gif' THEN 6
          ELSE 7
        END,
        id ASC
      LIMIT 1
      `
    ).get(folderId) as { id: number } | undefined;

    return row?.id ?? null;
  },

  getImageDetail(
    id: number,
    mediaType?: MediaType,
    allowHiddenCover = false,
    folderImageOrder: FolderImageOrder = 'newest',
    browsingFolderId?: number
  ): ImageDetail | undefined {
    return postRepository.getPostDetail(id, folderImageOrder, browsingFolderId) as ImageDetail | undefined;
  },

  countDeleted(): number {
    return Number((database.prepare('SELECT COUNT(*) AS count FROM images WHERE is_deleted = 1').get() as { count: number }).count);
  },

  countWithThumbnail(): number {
    return Number(
      (
        database
          .prepare("SELECT COUNT(*) AS count FROM images WHERE thumbnail_path IS NOT NULL AND TRIM(thumbnail_path) != ''")
          .get() as { count: number }
      ).count
    );
  },

  countWithPreview(): number {
    return Number(
      (
        database
          .prepare("SELECT COUNT(*) AS count FROM images WHERE preview_path IS NOT NULL AND TRIM(preview_path) != ''")
          .get() as { count: number }
      ).count
    );
  },

  listMoveCandidates(fileSize: number, mtimeMs: number, extension: string, sourceId = primaryLocalSource().id): ImageRecord[] {
    return database.prepare(
      `
      SELECT *
      FROM images
      WHERE source_id = ? AND file_size = ?
        AND ROUND(mtime_ms) = ?
        AND LOWER(extension) = LOWER(?)
        AND is_deleted = 0
        AND is_trashed = 0
      ORDER BY id ASC
      `
    ).all(sourceId, fileSize, Math.round(mtimeMs), extension) as unknown as ImageRecord[];
  },

  listSoftDeletedDerivativeCandidates(cutoffIso: string): Array<Pick<ImageRecord, 'id' | 'thumbnail_path' | 'preview_path'>> {
    return database.prepare(
      `
      SELECT id, thumbnail_path, preview_path
      FROM images
      WHERE source_id IN (${LOCAL_SOURCE_IDS_SQL}) AND is_deleted = 1
        AND deleted_at IS NOT NULL
        AND deleted_at <= ?
      ORDER BY id ASC
      `
    ).all(cutoffIso) as Array<Pick<ImageRecord, 'id' | 'thumbnail_path' | 'preview_path'>>;
  }
};

export const likeRepository = {
  listAll(): LikeRecord[] {
    return database.prepare('SELECT post_id, post_id AS image_id, created_at FROM likes ORDER BY created_at DESC, post_id DESC').all() as unknown as LikeRecord[];
  },

  listAllLikes(): LikeRecord[] {
    return this.listAll();
  },

  getByImageId(imageId: number): LikeRecord | undefined {
    const postId = resolvePostIdByImageId(imageId);
    if (!postId) return undefined;
    return database.prepare('SELECT post_id, post_id AS image_id, created_at FROM likes WHERE post_id = ?').get(postId) as LikeRecord | undefined;
  },

  getByPostId(postId: number): LikeRecord | undefined {
    return database.prepare('SELECT post_id, post_id AS image_id, created_at FROM likes WHERE post_id = ?').get(postId) as LikeRecord | undefined;
  },

  count(): number {
    return Number(
      (
        database
          .prepare(
            `
            SELECT COUNT(*) AS count
            FROM likes
            INNER JOIN posts ON posts.id = likes.post_id
            INNER JOIN folders ON folders.id = posts.folder_id
            WHERE ${VISIBLE_POST_WHERE_SQL}
            `
          )
          .get() as { count: number }
      ).count
    );
  },

  listLikedImages(page: number = 1, limit: number = 1000): FeedImage[] {
    const offset = (page - 1) * limit;
    const posts = database.prepare(
      `
      SELECT
        posts.id,
    ${POST_SOURCE_COLUMNS_SQL},
        posts.folder_id AS folderId,
        folders.slug AS folderSlug,
        folders.name AS folderName,
        folders.folder_path AS folderPath,
        images.filename,
        posts.caption AS caption,
        posts.post_type AS postType,
        posts.source_path AS sourcePath,
        images.width,
        images.height,
        images.media_type AS mediaType,
        images.duration_ms AS durationMs,
        images.is_animated AS isAnimated,
        images.thumbnail_path AS thumbnailUrl,
        images.preview_path AS previewUrl,
        images.playback_strategy AS playbackStrategy,
        images.video_delivery_policy AS videoDeliveryPolicy,
        posts.sort_timestamp AS sortTimestamp,
        posts.taken_at AS takenAt,
        1 AS isSaved,
        places.id AS placeId,
        places.slug AS placeSlug,
        places.display_name AS placeName,
        places.kind AS placeKind,
        places.is_approximate AS placeIsApproximate
      FROM likes
      INNER JOIN posts ON posts.id = likes.post_id
      INNER JOIN folders ON folders.id = posts.folder_id
      JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
      JOIN images ON images.id = post_items.image_id
      LEFT JOIN places ON places.id = posts.place_id
      WHERE ${VISIBLE_POST_WHERE_SQL}
      ORDER BY likes.created_at DESC, likes.post_id DESC
      LIMIT ? OFFSET ?
      `
    ).all(limit, offset) as unknown as FeedPost[];

    return postRepository.hydratePostItems(posts);
  },

  listLikedOlderThan(page: number, limit: number, cutoffTimestamp: number): FeedImage[] {
    const offset = (page - 1) * limit;
    const posts = database.prepare(
      `
      SELECT
        posts.id,
    ${POST_SOURCE_COLUMNS_SQL},
        posts.folder_id AS folderId,
        folders.slug AS folderSlug,
        folders.name AS folderName,
        folders.folder_path AS folderPath,
        images.filename,
        posts.caption AS caption,
        posts.post_type AS postType,
        posts.source_path AS sourcePath,
        images.width,
        images.height,
        images.media_type AS mediaType,
        images.duration_ms AS durationMs,
        images.is_animated AS isAnimated,
        images.thumbnail_path AS thumbnailUrl,
        images.preview_path AS previewUrl,
        images.playback_strategy AS playbackStrategy,
        images.video_delivery_policy AS videoDeliveryPolicy,
        posts.sort_timestamp AS sortTimestamp,
        posts.taken_at AS takenAt,
        1 AS isSaved,
        places.id AS placeId,
        places.slug AS placeSlug,
        places.display_name AS placeName,
        places.kind AS placeKind,
        places.is_approximate AS placeIsApproximate
      FROM likes
      INNER JOIN posts ON posts.id = likes.post_id
      INNER JOIN folders ON folders.id = posts.folder_id
      JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
      JOIN images ON images.id = post_items.image_id
      LEFT JOIN places ON places.id = posts.place_id
      WHERE ${VISIBLE_POST_WHERE_SQL} AND ${EFFECTIVE_FEED_TIME_SQL} <= ?
      ORDER BY likes.created_at DESC, likes.post_id DESC
      LIMIT ? OFFSET ?
      `
    ).all(cutoffTimestamp, limit, offset) as unknown as FeedPost[];

    return postRepository.hydratePostItems(posts);
  },

  listRecentCandidates(offset: number, limit: number, cutoffTimestamp: number): FeedImage[] {
    const posts = database.prepare(
      `
      SELECT
        posts.id,
    ${POST_SOURCE_COLUMNS_SQL},
        posts.folder_id AS folderId,
        folders.slug AS folderSlug,
        folders.name AS folderName,
        folders.folder_path AS folderPath,
        images.filename,
        posts.caption AS caption,
        posts.post_type AS postType,
        posts.source_path AS sourcePath,
        images.width,
        images.height,
        images.media_type AS mediaType,
        images.duration_ms AS durationMs,
        images.is_animated AS isAnimated,
        images.thumbnail_path AS thumbnailUrl,
        images.preview_path AS previewUrl,
        images.playback_strategy AS playbackStrategy,
        images.video_delivery_policy AS videoDeliveryPolicy,
        posts.sort_timestamp AS sortTimestamp,
        posts.taken_at AS takenAt,
        1 AS isSaved,
        places.id AS placeId,
        places.slug AS placeSlug,
        places.display_name AS placeName,
        places.kind AS placeKind,
        places.is_approximate AS placeIsApproximate
      FROM likes
      INNER JOIN posts ON posts.id = likes.post_id
      INNER JOIN folders ON folders.id = posts.folder_id
      JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
      JOIN images ON images.id = post_items.image_id
      LEFT JOIN places ON places.id = posts.place_id
      WHERE ${VISIBLE_POST_WHERE_SQL} AND ${EFFECTIVE_FEED_TIME_SQL} <= ?
      ORDER BY likes.created_at DESC, likes.post_id DESC
      LIMIT ? OFFSET ?
      `
    ).all(cutoffTimestamp, limit, offset) as unknown as FeedPost[];

    return postRepository.hydratePostItems(posts);
  },

  upsert(postId: number): LikeRecord {
    const createdAt = nowIso();
    database.prepare(
      `
      INSERT INTO likes (post_id, created_at)
      VALUES (?, ?)
      ON CONFLICT(post_id) DO UPDATE SET
        created_at = excluded.created_at
      `
    ).run(postId, createdAt);

    return (this.getByPostId(postId) ?? { post_id: postId, image_id: postId, created_at: createdAt }) as LikeRecord;
  },

  remove(postId: number): boolean {
    const result = database.prepare('DELETE FROM likes WHERE post_id = ?').run(postId);
    return Number(result.changes ?? 0) > 0;
  },

  removeByFolder(folderId: number): number {
    const result = database.prepare(
      'DELETE FROM likes WHERE post_id IN (SELECT id FROM posts WHERE folder_id = ?)'
    ).run(folderId);
    return Number(result.changes ?? 0);
  }
};

export const collectionRepository = {
  ensureDefaultCollection(): CollectionRecord {
    const existingDefault = database.prepare('SELECT * FROM collections WHERE is_default = 1 LIMIT 1').get() as CollectionRecord | undefined;
    if (existingDefault) {
      if (existingDefault.name !== DEFAULT_COLLECTION_NAME) {
        database.prepare('UPDATE collections SET name = ?, updated_at = ? WHERE id = ?').run(DEFAULT_COLLECTION_NAME, nowIso(), existingDefault.id);
      }

      return this.getById(existingDefault.id) as CollectionRecord;
    }

    const savedCollection = this.getBySlug(DEFAULT_COLLECTION_SLUG);
    if (savedCollection) {
      database
        .prepare('UPDATE collections SET name = ?, is_default = 1, updated_at = ? WHERE id = ?')
        .run(DEFAULT_COLLECTION_NAME, nowIso(), savedCollection.id);
      return this.getById(savedCollection.id) as CollectionRecord;
    }

    database
      .prepare('INSERT INTO collections (slug, name, is_default, created_at, updated_at) VALUES (?, ?, 1, ?, ?)')
      .run(DEFAULT_COLLECTION_SLUG, DEFAULT_COLLECTION_NAME, nowIso(), nowIso());

    return this.getBySlug(DEFAULT_COLLECTION_SLUG) as CollectionRecord;
  },

  getById(id: number): CollectionRecord | undefined {
    return database.prepare('SELECT * FROM collections WHERE id = ?').get(id) as CollectionRecord | undefined;
  },

  getDefaultCollection(): CollectionRecord {
    return this.ensureDefaultCollection();
  },

  repairDefaultMemberships(): number {
    const defaultCollection = this.ensureDefaultCollection();
    const timestamp = nowIso();
    const result = database
      .prepare(
        `
        INSERT OR IGNORE INTO collection_items (collection_id, post_id, created_at)
        SELECT ?, custom_items.post_id, ?
        FROM collection_items AS custom_items
        INNER JOIN collections AS custom_collections ON custom_collections.id = custom_items.collection_id
        LEFT JOIN collection_items AS default_items
          ON default_items.collection_id = ? AND default_items.post_id = custom_items.post_id
        WHERE custom_collections.is_default = 0
          AND default_items.post_id IS NULL
        `
      )
      .run(defaultCollection.id, timestamp, defaultCollection.id);

    const repairedCount = Number(result.changes ?? 0);
    if (repairedCount > 0) {
      database.prepare('UPDATE collections SET updated_at = ? WHERE id = ?').run(timestamp, defaultCollection.id);
    }

    return repairedCount;
  },

  getBySlug(slug: string): CollectionRecord | undefined {
    return database.prepare('SELECT * FROM collections WHERE slug = ?').get(slug) as CollectionRecord | undefined;
  },

  create(name: string): CollectionRecord {
    this.ensureDefaultCollection();
    const normalizedName = name.trim().toLocaleLowerCase();
    const existingName = database
      .prepare('SELECT id FROM collections WHERE LOWER(name) = ? LIMIT 1')
      .get(normalizedName) as { id: number } | undefined;
    if (existingName) {
      throw new Error('Collection name already exists.');
    }

    const existingSlugs = new Set((database.prepare('SELECT slug FROM collections').all() as Array<{ slug: string }>).map((row) => row.slug));
    const slug = resolveUniqueSlug(name, existingSlugs, slugifyFolderName);
    const timestamp = nowIso();

    database
      .prepare('INSERT INTO collections (slug, name, is_default, created_at, updated_at) VALUES (?, ?, 0, ?, ?)')
      .run(slug, name, timestamp, timestamp);

    return this.getBySlug(slug) as CollectionRecord;
  },

  updateName(slug: string, name: string): CollectionRecord | undefined {
    this.ensureDefaultCollection();
    const collection = this.getBySlug(slug);
    if (!collection || collection.is_default === 1) {
      return undefined;
    }

    const normalizedName = name.trim().toLocaleLowerCase();
    const existingName = database
      .prepare('SELECT id FROM collections WHERE LOWER(name) = ? AND id != ? LIMIT 1')
      .get(normalizedName, collection.id) as { id: number } | undefined;
    if (existingName) {
      throw new Error('Collection name already exists.');
    }

    database
      .prepare('UPDATE collections SET name = ?, updated_at = ? WHERE id = ?')
      .run(name.trim(), nowIso(), collection.id);

    return this.getById(collection.id);
  },

  delete(slug: string): CollectionRecord | undefined {
    const collection = this.getBySlug(slug);
    if (!collection || collection.is_default === 1) {
      return undefined;
    }

    database.prepare('DELETE FROM collections WHERE id = ?').run(collection.id);

    return collection;
  },

  listSummaries(): CollectionSummaryRecord[] {
    this.ensureDefaultCollection();
    return database
      .prepare(
        `
        SELECT
          collections.*,
          (
            SELECT COUNT(*)
            FROM collection_items
            INNER JOIN posts ON posts.id = collection_items.post_id
            JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
            JOIN images ON images.id = pi.image_id
            INNER JOIN folders ON folders.id = posts.folder_id
            WHERE collection_items.collection_id = collections.id AND ${VISIBLE_POST_WHERE_SQL}
          ) AS item_count,
          (
            SELECT pi.image_id
            FROM collection_items
            INNER JOIN posts ON posts.id = collection_items.post_id
            JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
            JOIN images ON images.id = pi.image_id
            INNER JOIN folders ON folders.id = posts.folder_id
            WHERE collection_items.collection_id = collections.id AND ${VISIBLE_POST_WHERE_SQL}
            ORDER BY collection_items.created_at DESC, collection_items.post_id DESC
            LIMIT 1
          ) AS cover_image_id,
          (
            SELECT images.thumbnail_path
            FROM collection_items
            INNER JOIN posts ON posts.id = collection_items.post_id
            JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
            JOIN images ON images.id = pi.image_id
            INNER JOIN folders ON folders.id = posts.folder_id
            WHERE collection_items.collection_id = collections.id AND ${VISIBLE_POST_WHERE_SQL}
            ORDER BY collection_items.created_at DESC, collection_items.post_id DESC
            LIMIT 1
          ) AS cover_thumbnail_path,
          (
            SELECT GROUP_CONCAT(preview_images.image_id)
            FROM (
              SELECT pi.image_id
              FROM collection_items
              INNER JOIN posts ON posts.id = collection_items.post_id
              JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
              JOIN images ON images.id = pi.image_id
              INNER JOIN folders ON folders.id = posts.folder_id
              WHERE collection_items.collection_id = collections.id AND ${VISIBLE_POST_WHERE_SQL}
              ORDER BY collection_items.created_at DESC, collection_items.post_id DESC
              LIMIT 4
            ) AS preview_images
          ) AS preview_image_ids,
          (
            SELECT collection_items.post_id
            FROM collection_items
            INNER JOIN posts ON posts.id = collection_items.post_id
            JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
            JOIN images ON images.id = pi.image_id
            INNER JOIN folders ON folders.id = posts.folder_id
            WHERE collection_items.collection_id = collections.id AND ${VISIBLE_POST_WHERE_SQL}
            ORDER BY collection_items.created_at DESC, collection_items.post_id DESC
            LIMIT 1
          ) AS cover_post_id
        FROM collections
        ORDER BY collections.is_default DESC, collections.updated_at DESC, collections.id DESC
        `
      )
      .all() as unknown as CollectionSummaryRecord[];
  },

  listMembershipsForImage(postId: number): CollectionMembershipRecord[] {
    this.ensureDefaultCollection();
    return database
      .prepare(
        `
        SELECT
          collections.*,
          (
            SELECT COUNT(*)
            FROM collection_items
            INNER JOIN posts ON posts.id = collection_items.post_id
            JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
            JOIN images ON images.id = pi.image_id
            INNER JOIN folders ON folders.id = posts.folder_id
            WHERE collection_items.collection_id = collections.id AND ${VISIBLE_POST_WHERE_SQL}
          ) AS item_count,
          (
            SELECT pi.image_id
            FROM collection_items
            INNER JOIN posts ON posts.id = collection_items.post_id
            JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
            JOIN images ON images.id = pi.image_id
            INNER JOIN folders ON folders.id = posts.folder_id
            WHERE collection_items.collection_id = collections.id AND ${VISIBLE_POST_WHERE_SQL}
            ORDER BY collection_items.created_at DESC, collection_items.post_id DESC
            LIMIT 1
          ) AS cover_image_id,
          (
            SELECT images.thumbnail_path
            FROM collection_items
            INNER JOIN posts ON posts.id = collection_items.post_id
            JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
            JOIN images ON images.id = pi.image_id
            INNER JOIN folders ON folders.id = posts.folder_id
            WHERE collection_items.collection_id = collections.id AND ${VISIBLE_POST_WHERE_SQL}
            ORDER BY collection_items.created_at DESC, collection_items.post_id DESC
            LIMIT 1
          ) AS cover_thumbnail_path,
          (
            SELECT GROUP_CONCAT(preview_images.image_id)
            FROM (
              SELECT pi.image_id
              FROM collection_items
              INNER JOIN posts ON posts.id = collection_items.post_id
              JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
              JOIN images ON images.id = pi.image_id
              INNER JOIN folders ON folders.id = posts.folder_id
              WHERE collection_items.collection_id = collections.id AND ${VISIBLE_POST_WHERE_SQL}
              ORDER BY collection_items.created_at DESC, collection_items.post_id DESC
              LIMIT 4
            ) AS preview_images
          ) AS preview_image_ids,
          (
            CASE WHEN EXISTS (
              SELECT 1
              FROM collection_items
              WHERE collection_items.collection_id = collections.id
                AND collection_items.post_id = ?
            ) THEN 1 ELSE 0 END
          ) AS contains_image,
          (
            CASE WHEN EXISTS (
              SELECT 1
              FROM collection_items
              WHERE collection_items.collection_id = collections.id
                AND collection_items.post_id = ?
            ) THEN 1 ELSE 0 END
          ) AS contains_post
        FROM collections
        ORDER BY collections.is_default DESC, collections.updated_at DESC, collections.id DESC
        `
      )
      .all(postId, postId) as unknown as CollectionMembershipRecord[];
  },

  getSummaryBySlug(slug: string): CollectionSummaryRecord | undefined {
    return this.listSummaries().find((item) => item.slug === slug);
  },

  countImages(slug: string): number {
    const collection = this.getBySlug(slug);
    if (!collection) {
      return 0;
    }
    return Number(
      (
        database
          .prepare(
            `
            SELECT COUNT(*) AS count
            FROM collection_items
            INNER JOIN posts ON posts.id = collection_items.post_id
            JOIN post_items pi ON pi.post_id = posts.id AND pi.position = 1
            JOIN images ON images.id = pi.image_id
            INNER JOIN folders ON folders.id = posts.folder_id
            WHERE collection_items.collection_id = ? AND ${VISIBLE_POST_WHERE_SQL}
            `
          )
          .get(collection.id) as { count: number }
      ).count
    );
  },

  listCollectionImages(slug: string, page: number, limit: number): FeedPost[] {
    const collection = this.getBySlug(slug);
    if (!collection) {
      return [];
    }

    const offset = (page - 1) * limit;
    const posts = database.prepare(
      `
      SELECT
        posts.id,
    ${POST_SOURCE_COLUMNS_SQL},
        posts.folder_id AS folderId,
        folders.slug AS folderSlug,
        folders.name AS folderName,
        folders.folder_path AS folderPath,
        images.filename,
        posts.caption AS caption,
        posts.post_type AS postType,
        posts.source_path AS sourcePath,
        images.width,
        images.height,
        images.media_type AS mediaType,
        images.duration_ms AS durationMs,
        images.is_animated AS isAnimated,
        images.thumbnail_path AS thumbnailUrl,
        images.preview_path AS previewUrl,
        images.playback_strategy AS playbackStrategy,
        images.video_delivery_policy AS videoDeliveryPolicy,
        posts.sort_timestamp AS sortTimestamp,
        posts.taken_at AS takenAt,
        1 AS isSaved,
        places.id AS placeId,
        places.slug AS placeSlug,
        places.display_name AS placeName,
        places.kind AS placeKind,
        places.is_approximate AS placeIsApproximate
      FROM collection_items
      INNER JOIN posts ON posts.id = collection_items.post_id
      INNER JOIN folders ON folders.id = posts.folder_id
      JOIN post_items ON post_items.post_id = posts.id AND post_items.position = 1
      JOIN images ON images.id = post_items.image_id
      LEFT JOIN places ON places.id = posts.place_id
      WHERE collection_items.collection_id = ? AND ${VISIBLE_POST_WHERE_SQL}
      ORDER BY collection_items.created_at DESC, collection_items.post_id DESC
      LIMIT ? OFFSET ?
      `
    ).all(collection.id, limit, offset) as unknown as FeedPost[];

    return postRepository.hydratePostItems(posts);
  },

  listImages(slug: string, page: number, limit: number): FeedPost[] {
    return this.listCollectionImages(slug, page, limit);
  },

  isImageSaved(postId: number): boolean {
    const defaultCollection = this.ensureDefaultCollection();
    return Number(
      (
        database
          .prepare('SELECT COUNT(*) AS count FROM collection_items WHERE collection_id = ? AND post_id = ?')
          .get(defaultCollection.id, postId) as { count: number }
      ).count
    ) > 0;
  },

  saveToDefault(postId: number): CollectionRecord {
    const defaultCollection = this.ensureDefaultCollection();
    this.addItem(defaultCollection.id, postId);
    return defaultCollection;
  },

  unsaveEverywhere(postId: number): void {
    database.prepare('DELETE FROM collection_items WHERE post_id = ?').run(postId);
  },

  addImage(slug: string, postId: number): CollectionRecord | undefined {
    const collection = this.getBySlug(slug);
    if (!collection) {
      return undefined;
    }
    this.addItem(collection.id, postId);
    return collection;
  },

  removeImage(slug: string, postId: number): CollectionRecord {
    const collection = this.getBySlug(slug);
    if (!collection) {
      throw new Error(`Collection not found: ${slug}`);
    }
    this.removeItem(collection.id, postId);
    return collection;
  },

  addItem(collectionId: number, postId: number): boolean {
    const collection = this.getById(collectionId);
    if (!collection) {
      return false;
    }

    const timestamp = nowIso();
    database.prepare('INSERT OR IGNORE INTO collection_items (collection_id, post_id, created_at) VALUES (?, ?, ?)').run(
      collectionId,
      postId,
      timestamp
    );

    if (collection.is_default === 0) {
      this.repairDefaultMemberships();
    }

    database.prepare('UPDATE collections SET updated_at = ? WHERE id = ?').run(timestamp, collectionId);
    return true;
  },

  removeItem(collectionId: number, postId: number): boolean {
    const collection = this.getById(collectionId);
    if (!collection) {
      return false;
    }

    const timestamp = nowIso();
    database.prepare('DELETE FROM collection_items WHERE collection_id = ? AND post_id = ?').run(collectionId, postId);

    database.prepare('UPDATE collections SET updated_at = ? WHERE id = ?').run(timestamp, collectionId);
    return true;
  },

  toggleDefaultMembership(postId: number): boolean {
    const defaultCollection = this.ensureDefaultCollection();
    const isCurrentlySaved = Number(
      (
        database
          .prepare('SELECT COUNT(*) AS count FROM collection_items WHERE collection_id = ? AND post_id = ?')
          .get(defaultCollection.id, postId) as { count: number }
      ).count
    ) > 0;

    if (isCurrentlySaved) {
      this.removeItem(defaultCollection.id, postId);
      return false;
    }

    this.addItem(defaultCollection.id, postId);
    return true;
  }
};

export const folderShareLinkRepository = {
  create(input: CreateFolderShareLinkInput): FolderShareLinkRecord {
    return this.createLink(input);
  },

  createLink(input: CreateFolderShareLinkInput): FolderShareLinkRecord {
    database
      .prepare(
        `
        INSERT INTO folder_share_links (
          folder_id, token_hash, token_prefix, expires_at, revoked_at, allow_original_downloads, created_at
        )
        VALUES (?, ?, ?, ?, NULL, 0, ?)
        `
      )
      .run(input.folderId, input.tokenHash, input.tokenPrefix, input.expiresAt, nowIso());

    return database
      .prepare('SELECT * FROM folder_share_links WHERE token_hash = ?')
      .get(input.tokenHash) as unknown as FolderShareLinkRecord;
  },

  getById(id: number): FolderShareLinkRecord | undefined {
    return database.prepare('SELECT * FROM folder_share_links WHERE id = ?').get(id) as FolderShareLinkRecord | undefined;
  },

  getByTokenHash(tokenHash: string): FolderShareLinkRecord | undefined {
    return database.prepare('SELECT * FROM folder_share_links WHERE token_hash = ?').get(tokenHash) as FolderShareLinkRecord | undefined;
  },

  listByFolder(folderId: number): FolderShareLinkRecord[] {
    return database
      .prepare('SELECT * FROM folder_share_links WHERE folder_id = ? ORDER BY created_at DESC, id DESC')
      .all(folderId) as unknown as FolderShareLinkRecord[];
  },

  revoke(id: number, folderId: number): FolderShareLinkRecord | undefined {
    return this.revokeLink(folderId, id);
  },

  revokeLink(folderId: number, id: number): FolderShareLinkRecord | undefined {
    const revokedAt = nowIso();
    database
      .prepare(
        `
        UPDATE folder_share_links
        SET revoked_at = ?
        WHERE id = ? AND folder_id = ? AND revoked_at IS NULL
        `
      )
      .run(revokedAt, id, folderId);

    return this.getById(id);
  },

  touchLastUsed(id: number): void {
    database.prepare('UPDATE folder_share_links SET last_used_at = ? WHERE id = ?').run(nowIso(), id);
  }
};

export const folderShareRepository = folderShareLinkRepository;

export function listFolderIdsRequiringSharedPreviews(now = nowIso()): Set<number> {
  const activeLinkFolderIds = database.prepare(
    `
    SELECT DISTINCT folder_id
    FROM folder_share_links
    WHERE revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > ?)
    `
  ).all(now) as Array<{ folder_id: number }>;
  const passwordFolderIds = database.prepare(
    'SELECT folder_id FROM folder_share_passwords'
  ).all() as Array<{ folder_id: number }>;
  const requiringFolderIds = new Set([
    ...activeLinkFolderIds.map((row) => row.folder_id),
    ...passwordFolderIds.map((row) => row.folder_id)
  ]);

  const carouselSourceFolders = database.prepare(
    `
    SELECT id, carousel_owner_folder_id
    FROM folders
    WHERE role = 'carousel_source'
      AND carousel_owner_folder_id IS NOT NULL
    `
  ).all() as Array<{ id: number; carousel_owner_folder_id: number }>;
  for (const folder of carouselSourceFolders) {
    if (requiringFolderIds.has(folder.carousel_owner_folder_id)) {
      requiringFolderIds.add(folder.id);
    }
  }

  return requiringFolderIds;
}

export const folderSharePasswordRepository = {
  get(folderId: number): FolderSharePasswordRecord | undefined {
    return database
      .prepare('SELECT * FROM folder_share_passwords WHERE folder_id = ?')
      .get(folderId) as FolderSharePasswordRecord | undefined;
  },

  upsert(input: UpsertFolderSharePasswordInput): FolderSharePasswordRecord {
    database.exec('BEGIN TRANSACTION;');
    try {
      database.prepare('UPDATE folders SET share_password_version = share_password_version + 1 WHERE id = ?').run(input.folderId);
      const folder = database.prepare('SELECT share_password_version FROM folders WHERE id = ?').get(input.folderId) as { share_password_version: number } | undefined;
      const version = folder ? folder.share_password_version : 1;

      database
        .prepare(
          `
          INSERT INTO folder_share_passwords (
            folder_id,
            password_hash,
            password_salt,
            version,
            updated_at
          )
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(folder_id) DO UPDATE SET
            password_hash = excluded.password_hash,
            password_salt = excluded.password_salt,
            version = excluded.version,
            updated_at = excluded.updated_at
          `
        )
        .run(input.folderId, input.passwordHash, input.passwordSalt, version, nowIso());

      database.exec('COMMIT;');
      return this.get(input.folderId) as FolderSharePasswordRecord;
    } catch (error) {
      database.exec('ROLLBACK;');
      throw error;
    }
  },

  remove(folderId: number): boolean {
    database.exec('BEGIN TRANSACTION;');
    try {
      database.prepare('UPDATE folders SET share_password_version = share_password_version + 1 WHERE id = ?').run(folderId);
      const result = database.prepare('DELETE FROM folder_share_passwords WHERE folder_id = ?').run(folderId);
      database.exec('COMMIT;');
      return Number(result.changes ?? 0) > 0;
    } catch (error) {
      database.exec('ROLLBACK;');
      throw error;
    }
  }
};

export const collectionConstants = {
  defaultCollectionSlug: DEFAULT_COLLECTION_SLUG,
  defaultCollectionName: DEFAULT_COLLECTION_NAME
} as const;

export const appSettingsRepository = {
  get(key: string): string | null {
    const row = database.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as Pick<AppSettingRecord, 'value'> | undefined;
    return row?.value ?? null;
  },

  set(key: string, value: string): void {
    database
      .prepare(
        `
        INSERT INTO app_settings (key, value)
        VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
        `
      )
      .run(key, value);
  },

  setMany(entries: { key: string; value: string }[]): void {
    if (entries.length === 0) return;
    const stmt = database.prepare(
      `
      INSERT INTO app_settings (key, value)
      VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `
    );
    database.exec('BEGIN');
    try {
      for (const entry of entries) {
        stmt.run(entry.key, entry.value);
      }
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  },

  remove(key: string): void {
    database.prepare('DELETE FROM app_settings WHERE key = ?').run(key);
  }
};

export const maintenanceRepository = {
  resetLibraryIndex(sourceId = primaryLocalSource().id, removeSource = false): void {
    database.exec('BEGIN IMMEDIATE');
    try {
      database.prepare('UPDATE folders SET avatar_image_id = NULL WHERE source_id = ?').run(sourceId);
      database.prepare('DELETE FROM posts WHERE source_id = ?').run(sourceId);
      database.prepare('DELETE FROM images WHERE source_id = ?').run(sourceId);
      database.prepare('DELETE FROM folders WHERE source_id = ?').run(sourceId);
      database.prepare('DELETE FROM folder_scan_state WHERE source_id = ?').run(sourceId);
      database.prepare(`
        DELETE FROM app_settings WHERE key IN (
          SELECT ? || id FROM scan_runs WHERE source_id = ?
        )
      `).run(SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX, sourceId);
      database.prepare('DELETE FROM scan_runs WHERE source_id = ?').run(sourceId);
      if (removeSource) database.prepare("DELETE FROM media_sources WHERE id = ? AND kind = 'local' AND managed_by = 'settings'").run(sourceId);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  }
};

export const folderScanStateRepository = {
  getAll(sourceId = primaryLocalSource().id): FolderScanStateRecord[] {
    return database.prepare('SELECT * FROM folder_scan_state WHERE source_id = ? ORDER BY folder_path ASC').all(sourceId) as unknown as FolderScanStateRecord[];
  },

  upsert(input: UpsertFolderScanStateInput): void {
    const normalizedFolderPath = normalizePath(input.folderPath);
    database
      .prepare(
        `
        INSERT INTO folder_scan_state (source_id, folder_path, signature, file_count, max_mtime_ms, total_size, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_id, folder_path) DO UPDATE SET
          signature = excluded.signature,
          file_count = excluded.file_count,
          max_mtime_ms = excluded.max_mtime_ms,
          total_size = excluded.total_size,
          updated_at = excluded.updated_at
        `
      )
      .run(input.sourceId ?? primaryLocalSource().id, normalizedFolderPath, input.signature, input.fileCount, input.maxMtimeMs, input.totalSize, nowIso());
  },

  delete(folderPath: string, sourceId = primaryLocalSource().id): number {
    const result = database.prepare('DELETE FROM folder_scan_state WHERE source_id = ? AND folder_path = ?').run(sourceId, normalizePath(folderPath));
    return Number(result.changes ?? 0);
  },

  deleteTree(folderPath: string, sourceId = primaryLocalSource().id): number {
    const normalizedFolderPath = normalizePath(folderPath);
    const result = database
      .prepare('DELETE FROM folder_scan_state WHERE source_id = ? AND (folder_path = ? OR substr(folder_path, 1, length(?)) = ?)')
      .run(sourceId, normalizedFolderPath, `${normalizedFolderPath}/`, `${normalizedFolderPath}/`);
    return Number(result.changes ?? 0);
  },

  deleteMissing(activeFolderPaths: string[], sourceId = primaryLocalSource().id): number {
    if (activeFolderPaths.length === 0) {
      const result = database.prepare('DELETE FROM folder_scan_state WHERE source_id = ?').run(sourceId);
      return Number(result.changes ?? 0);
    }

    const normalizedFolderPaths = activeFolderPaths.map((folderPath) => normalizePath(folderPath));
    const statement = database.prepare(`DELETE FROM folder_scan_state WHERE source_id = ? AND folder_path NOT IN (SELECT value FROM json_each(?))`);
    const result = statement.run(sourceId, JSON.stringify(normalizedFolderPaths));
    return Number(result.changes ?? 0);
  }
};

export const scanRunRepository = {
  start(sourceId = primaryLocalSource().id): number {
    const startedAt = nowIso();
    const result = database
      .prepare('INSERT INTO scan_runs (source_id, started_at, status, scanned_files, new_files, updated_files, removed_files) VALUES (?, ?, ?, 0, 0, 0, 0)')
      .run(sourceId, startedAt, 'running');

    return Number(result.lastInsertRowid);
  },

  finish(runId: number, input: Omit<ScanRunRecord, 'id' | 'started_at'>): void {
    database.prepare(
      `
      UPDATE scan_runs
      SET finished_at = ?, status = ?, scanned_files = ?, new_files = ?, updated_files = ?, removed_files = ?, error_text = ?, warning_count = ?, warning_text = ?
      WHERE id = ?
      `
    ).run(
      input.finished_at,
      input.status,
      input.scanned_files,
      input.new_files,
      input.updated_files,
      input.removed_files,
      input.error_text,
      input.warning_count ?? 0,
      input.warning_text ?? null,
      runId
    );
  },

  latest(): ScanRunRecord | undefined {
    return database.prepare('SELECT * FROM scan_runs ORDER BY id DESC LIMIT 1').get() as ScanRunRecord | undefined;
  },

  latestCompleted(): ScanRunRecord | undefined {
    return database
      .prepare('SELECT * FROM scan_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1')
      .get() as ScanRunRecord | undefined;
  },

  recoverInterrupted(): void {
    database.prepare(`
      UPDATE scan_runs
      SET finished_at = ?, status = 'failed', error_text = 'Scan interrupted by server restart. Run a scan to continue.'
      WHERE finished_at IS NULL AND status = 'running'
    `).run(nowIso());
  },

  recentIssues(): ScanRunRecord[] {
    return database.prepare(`
      SELECT issues.* FROM (
        SELECT * FROM scan_runs
        WHERE finished_at IS NOT NULL AND status IN ('failed', 'completed_with_errors', 'skipped_unavailable')
        ORDER BY id DESC LIMIT 10
      ) AS issues
      WHERE NOT EXISTS (
        SELECT 1 FROM app_settings
        WHERE key = ? || issues.id AND value = issues.started_at || '/' || issues.finished_at
      )
      ORDER BY issues.id DESC
    `).all(SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX) as unknown as ScanRunRecord[];
  },

  acknowledgeIssues(results: Pick<ScanRunRecord, 'id' | 'started_at' | 'finished_at'>[]): void {
    database.prepare(`
      INSERT INTO app_settings (key, value)
      SELECT ? || scan_runs.id, scan_runs.started_at || '/' || scan_runs.finished_at
      FROM scan_runs JOIN json_each(?) AS requested
        ON scan_runs.id = json_extract(requested.value, '$.id')
        AND scan_runs.started_at = json_extract(requested.value, '$.started_at')
        AND scan_runs.finished_at = json_extract(requested.value, '$.finished_at')
      WHERE scan_runs.finished_at IS NOT NULL
        AND scan_runs.status IN ('failed', 'completed_with_errors', 'skipped_unavailable')
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX, JSON.stringify(results));
  }
};
