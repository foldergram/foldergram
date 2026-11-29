import { databaseManager } from '../db/database.js';
import { checkLocalSourceDirectory, getLocalSource, isImmichSource, isSourceVisible, resolveLocalPath } from '../sources/local-source.js';
import { maintenanceOperationLock } from './maintenance-operation-lock.js';
import { imageBelongsToFolder } from '../immich/media.js';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { isHeicFile, isHeicMimeType } from '../utils/image-utils.js';

import {
  ALLOW_DOWNLOADS_SETTING_KEY,
  APP_DEFAULT_LOCALE_SETTING_KEY,
  CAROUSELS_APPLIED_MODE_SETTING_KEY,
  CAROUSELS_MIGRATION_DECISION_SETTING_KEY,
  EXCLUDED_FOLDERS_SETTING_KEY,
  FOLDER_IMAGE_DEFAULT_ORDER_SETTING_KEY,
  HOME_FEED_DEFAULT_MODE_SETTING_KEY,
  LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY,
  LIBRARY_REBUILD_REQUIRED_SETTING_KEY,
  NESTED_FOLDER_TITLE_FORMAT_SETTING_KEY,
  PREVIOUS_GALLERY_ROOT_SETTING_KEY,
  REELS_FEED_DEFAULT_MODE_SETTING_KEY,
  STORIES_MIGRATION_DECISION_SETTING_KEY,
  TREAT_CAROUSELS_AS_FOLDERS_SETTING_KEY,
  TREAT_STORIES_AS_FOLDERS_SETTING_KEY
} from '../constants/app-setting-keys.js';
import { appConfig } from '../config/env.js';
import {
  appSettingsRepository,
  collectionConstants,
  collectionRepository,
  folderRepository,
  folderScanStateRepository,
  imageRepository,
  likeRepository,
  placeRepository,
  postRepository,
  scanRunRepository
} from '../db/repositories.js';
import { parseTreatCarouselsAsFoldersSetting, serializeTreatCarouselsAsFoldersSetting } from '../utils/carousels-utils.js';
import type {
  CollectionMembershipRecord,
  CollectionSummaryRecord,
  FeedImage,
  FolderDirectoryQuery,
  FolderImageOrder,
  NestedFolderTitleFormat,
  FolderRecord,
  FolderSummaryRecord,
  ImageDetail,
  ImageRecord,
  MediaType,
  PlaceKind,
  PlaybackStrategy,
  PostMediaItem,
  PostRecord,
  ReelsFeedMode,
  SharedFeedItem,
  SharedFolderSummary,
  SharedImageDetail,
  TrashImage
} from '../types/models.js';
import {
  getEffectiveExcludedFolderRules,
  parseExcludedFolderRulesFromSetting,
  serializeExcludedFolderRulesForSetting
} from '../utils/excluded-folder-rules.js';
import { deserializeImageExifData } from '../utils/exif-utils.js';
import { buildMonthDayKey, countFeedBursts, diversifyFeedCandidates, groupFeedBursts, listMonthDayKeysAroundDate } from '../utils/feed-utils.js';
import { shouldPreferMomentRail, type FeedRailKind } from '../utils/feed-rail-utils.js';
import { parseNestedFolderTitleFormatSetting, serializeNestedFolderTitleFormatSetting } from '../utils/folder-title-format.js';
import { countSupportedRootMediaFiles } from '../utils/gallery-root-utils.js';
import { getHeicImportSetting } from './heic/import-setting.js';
import { resolveOriginalPath } from '../utils/media-paths.js';
import { getLeafPathName, getParentRelativePath, getPathBreadcrumb } from '../utils/path-utils.js';
import { measureOperation } from '../utils/perf-timing.js';
import {
  buildReelQueue,
  decodeReelCursor,
  encodeReelCursor,
  getReelSignalsFingerprint,
  normalizeReelAffinitySignals,
  type ReelAffinitySignals
} from '../utils/reels-utils.js';
import { parseTreatStoriesAsFoldersSetting, serializeTreatStoriesAsFoldersSetting } from '../utils/stories-utils.js';
import { resolveVideoPlaybackSource, type VideoDeliveryContext, type VideoPlaybackSource } from '../utils/video-playback-policy.js';
import { geodataService, placeResolutionService } from './place-service.js';
import { permanentDeletionService } from './permanent-deletion-service.js';
import { scannerService } from './scanner-service.js';
import { storageService } from './storage-service.js';

type FeedMode = 'recent' | 'rediscover' | 'random';
type SupportedLocale = 'en' | 'es' | 'zh' | 'de';

interface FeedCapsuleDefinition {
  id: string;
  title: string;
  subtitle: string;
  dateContext: string;
  momentDate?: MomentDateMetadata;
  minimumImageCount: number;
  count: () => number;
  list: (page: number, limit: number) => FeedImage[];
}

interface CalendarDateParts {
  year: number;
  month: number;
  day: number;
}

type MomentDateMetadata =
  | {
      type: 'on-this-day';
      date: CalendarDateParts;
    }
  | {
      type: 'this-week-previous-years';
      startDate: CalendarDateParts;
      endDate: CalendarDateParts;
    }
  | {
      type: 'from-last-year';
      referenceDate: CalendarDateParts;
      startDate: CalendarDateParts;
      endDate: CalendarDateParts;
    };

interface FeedRailDefinition {
  kind: FeedRailKind;
  title: string;
  description: string;
  singularLabel: string;
  capsules: FeedCapsuleDefinition[];
}

interface DeleteFolderOptions {
  deleteSourceFolder?: boolean;
}

interface StoryRailCapsule {
  id: string;
  title: string;
  subtitle: string;
  dateContext: string;
  imageCount: number;
  coverImage: FeedImage;
  presentation: 'avatar' | 'highlight';
  latestActivityTimestamp: number;
}

interface StoryRailPayload {
  railKind: 'stories';
  railTitle: string;
  railDescription: string;
  railSingularLabel: string;
  hasAvatarStory: boolean;
  avatarStoryId: string | null;
  items: StoryRailCapsule[];
  highlights: StoryRailCapsule[];
}

const REDISCOVER_MIN_AGE_MS = 1000 * 60 * 60 * 24 * 180;
const DIVERSIFIED_FETCH_BATCH_SIZE = 72;
const MAX_DIVERSIFIED_CANDIDATES = 2400;
const THIS_WEEK_RADIUS_DAYS = 7;
const LAST_YEAR_RADIUS_DAYS = 45;
const HIGHLIGHT_BATCH_CANDIDATE_LIMIT = 180;
const HIGHLIGHT_BATCH_COUNT = 3;
const HIGHLIGHT_CAPSULE_MAX_ITEMS = 30;
// Keep the rail visually distinct from the first home-feed screen when enough alternatives exist.
const HIGHLIGHT_FEED_OVERLAP_WINDOW = 18;
const RAIL_COVER_CANDIDATE_LIMIT = 12;
const FALLBACK_AVATAR_STORY_LIMIT = 10;
const FALLBACK_AVATAR_STORY_ID = '__story-avatar-fallback__';
const SUPPORTED_LOCALES = ['en', 'es', 'zh', 'de'] as const;

interface PlaceRowFields {
  placeId?: number | null;
  placeSlug?: string | null;
  placeName?: string | null;
  placeKind?: PlaceKind | null;
  placeIsApproximate?: number | null;
}

type IndexedFeedImage = FeedImage & PlaceRowFields & { playbackStrategy?: PlaybackStrategy | null; fileSize?: number | null };
type IndexedImageDetail = ImageDetail & PlaceRowFields & { playbackStrategy?: PlaybackStrategy | null; exifJson?: string | null };
type IndexedTrashImage = TrashImage & PlaceRowFields & { playbackStrategy?: PlaybackStrategy | null };
type ScanSummaryRecord = ReturnType<typeof scanRunRepository.latestCompleted>;

function toViewerSafeScanSummary(scan: ScanSummaryRecord | null) {
  if (!scan) {
    return null;
  }

  return {
    ...scan,
    error_text: null,
    warning_text: null
  };
}

function buildViewerSafeStorageReason(libraryAvailable: boolean): string | null {
  return libraryAvailable ? null : 'Configured library storage is unavailable.';
}

function parseFeedMode(value: string | null): FeedMode {
  return value === 'recent' || value === 'rediscover' || value === 'random' ? value : 'random';
}

function getDefaultHomeFeedMode(): FeedMode {
  return parseFeedMode(appSettingsRepository.get(HOME_FEED_DEFAULT_MODE_SETTING_KEY));
}

function parseSupportedLocale(value: string | null): SupportedLocale | null {
  if (!value) {
    return null;
  }

  return (SUPPORTED_LOCALES as readonly string[]).includes(value) ? (value as SupportedLocale) : null;
}

function getDefaultLocale(): SupportedLocale | null {
  return parseSupportedLocale(appSettingsRepository.get(APP_DEFAULT_LOCALE_SETTING_KEY));
}

function parseReelsFeedMode(value: string | null): ReelsFeedMode {
  return value === 'recommended' || value === 'recent' || value === 'random' ? value : 'random';
}

function getDefaultReelsFeedMode(): ReelsFeedMode {
  return parseReelsFeedMode(appSettingsRepository.get(REELS_FEED_DEFAULT_MODE_SETTING_KEY));
}

function resolveReelsSessionSeed(seed?: number): number {
  return Number.isFinite(seed)
    ? Number(seed)
    : Number(new Date().toISOString().slice(0, 10).replaceAll('-', ''));
}

function parseFolderImageOrder(value: string | null): FolderImageOrder {
  return value === 'oldest' ? 'oldest' : 'newest';
}

function getDefaultFolderImageOrder(): FolderImageOrder {
  return parseFolderImageOrder(appSettingsRepository.get(FOLDER_IMAGE_DEFAULT_ORDER_SETTING_KEY));
}

function getNestedFolderTitleFormat(): NestedFolderTitleFormat {
  return parseNestedFolderTitleFormatSetting(appSettingsRepository.get(NESTED_FOLDER_TITLE_FORMAT_SETTING_KEY));
}

function getTreatStoriesAsFolders(): boolean {
  return parseTreatStoriesAsFoldersSetting(appSettingsRepository.get(TREAT_STORIES_AS_FOLDERS_SETTING_KEY));
}

function getTreatCarouselsAsFolders(): boolean {
  return parseTreatCarouselsAsFoldersSetting(appSettingsRepository.get(TREAT_CAROUSELS_AS_FOLDERS_SETTING_KEY));
}

function getAllowDownloads(): boolean {
  return appSettingsRepository.get(ALLOW_DOWNLOADS_SETTING_KEY) !== 'false';
}

function getCustomExcludedFolders(): string[] {
  return parseExcludedFolderRulesFromSetting(appSettingsRepository.get(EXCLUDED_FOLDERS_SETTING_KEY));
}

function getExcludedFolderSettings() {
  const envExcludedFolders = [...appConfig.galleryExcludedFolders];
  const customExcludedFolders = getCustomExcludedFolders();

  return {
    envExcludedFolders,
    customExcludedFolders,
    effectiveExcludedFolders: getEffectiveExcludedFolderRules({
      envRules: envExcludedFolders,
      customRules: customExcludedFolders
    })
  };
}

function getStoriesMigrationStatus() {
  return {
    hasLegacyStoriesCandidates: folderRepository.hasLegacyStoriesCandidates(),
    decisionPending: appSettingsRepository.get(STORIES_MIGRATION_DECISION_SETTING_KEY) === null
  };
}

function getCarouselsMigrationStatus() {
  const decision = appSettingsRepository.get(CAROUSELS_MIGRATION_DECISION_SETTING_KEY);
  const selectedMode = serializeTreatCarouselsAsFoldersSetting(getTreatCarouselsAsFolders());
  const appliedMode = appSettingsRepository.get(CAROUSELS_APPLIED_MODE_SETTING_KEY);

  return {
    hasLegacyCarouselsCandidates: folderRepository.hasLegacyCarouselsCandidates(),
    decisionPending: decision === null,
    reconciliationPending: decision !== null && appliedMode !== selectedMode
  };
}

function getDerivativeAssetVersion(): string | null {
  const lastCompletedScanId = scanRunRepository.latestCompleted()?.id ?? null;
  return lastCompletedScanId === null ? null : String(lastCompletedScanId);
}

function toPublicMediaUrl(basePath: '/thumbnails' | '/previews', relativePath: string, version?: string | null): string {
  const remote = /^immich\/(\d+)\/assets\/([a-zA-Z0-9-]+)\/(thumbnail|preview)$/.exec(relativePath);
  if (remote) return `/api/remote-media/${remote[1]}/${remote[2]}/${remote[3]}`;
  const encodedSegments = relativePath.split('/').map(encodeURIComponent).join('/');
  if (!version) {
    return `${basePath}/${encodedSegments}`;
  }

  return `${basePath}/${encodedSegments}?v=${encodeURIComponent(version)}`;
}

function buildOriginalUrl(id: number): string {
  return `/api/originals/${id}`;
}

function appendVersion(url: string, version?: string | null): string {
  if (!version) {
    return url;
  }

  return `${url}?v=${encodeURIComponent(version)}`;
}

function buildShareThumbnailUrl(id: number, version?: string | null): string {
  return appendVersion(`/api/share/images/${id}/thumbnail`, version);
}

function buildSharePreviewUrl(id: number, version?: string | null): string {
  return appendVersion(`/api/share/images/${id}/preview`, version);
}

function buildPreviewUrl(
  image: {
    id: number;
    mediaType: MediaType;
    previewUrl: string;
    videoPlaybackSource?: VideoPlaybackSource | null;
  },
  useOriginalForImages = false,
  version?: string | null
): string {
  if (image.previewUrl.startsWith('immich/')) return toPublicMediaUrl('/previews', image.previewUrl, version);
  if (image.mediaType === 'image') {
    return useOriginalForImages
      ? buildOriginalUrl(image.id)
      : toPublicMediaUrl('/previews', image.previewUrl, version);
  }

  if (image.videoPlaybackSource === 'original') {
    return buildOriginalUrl(image.id);
  }

  return toPublicMediaUrl('/previews', image.previewUrl, version);
}

function getVideoPlaybackSource(image: {
  mediaType: MediaType;
  filename?: string | null;
  fileSize?: number | null;
  width?: number | null;
  height?: number | null;
  playbackStrategy?: PlaybackStrategy | null;
}, context: VideoDeliveryContext = 'normal'): VideoPlaybackSource | null {
  if (image.mediaType !== 'video') {
    return null;
  }

  return resolveVideoPlaybackSource({
    mediaType: image.mediaType,
    extension: path.extname(image.filename ?? ''),
    fileSize: image.fileSize,
    width: image.width,
    height: image.height,
    playbackStrategy: image.playbackStrategy
  }, context);
}

function mapPlaceSummaryFromRow(image: PlaceRowFields) {
  if (!image.placeId || !image.placeSlug || !image.placeName || !image.placeKind) {
    return null;
  }

  return {
    id: image.placeId,
    slug: image.placeSlug,
    name: image.placeName,
    kind: image.placeKind,
    isApproximate: image.placeIsApproximate === 1
  };
}

function resolveOriginalMediaFile(id: number): { path: string; filename: string } | null {
  if (!storageService.getState().libraryAvailable) {
    return null;
  }

  const detail = imageRepository.getById(id);
  if (!detail || isImmichSource(detail.source_id) || !isSourceVisible(detail.source_id) || detail.is_deleted || detail.is_trashed || scannerService.isLibraryRebuildRequired(detail.source_id)) {
    return null;
  }

  let resolvedPath: string;
  try {
    resolvedPath = resolveOriginalPath(detail.relative_path, detail.source_id);
  } catch {
    return null;
  }

  if (!resolvedPath || !fs.existsSync(resolvedPath)) {
    return null;
  }

  return {
    path: resolvedPath,
    filename: detail.filename
  };
}

function resolveWithinRoot(rootPath: string, targetPath: string): string | null {
  const resolved = path.resolve(targetPath);
  const relative = path.relative(path.resolve(rootPath), resolved);

  if ((relative.startsWith('..') || path.isAbsolute(relative)) || relative === '') {
    return relative === '' ? resolved : null;
  }

  return resolved;
}

function resolveStoredPathWithinRoot(rootPath: string, relativePath: string, label: string): string | null {
  const resolvedPath = resolveWithinRoot(rootPath, path.join(rootPath, relativePath));
  if (!resolvedPath && relativePath) {
    throw new Error(`Stored ${label} path is outside the configured root`);
  }

  return resolvedPath;
}

async function removeFileIfPresent(targetPath: string | null): Promise<void> {
  if (!targetPath) {
    return;
  }

  try {
    await fsPromises.unlink(targetPath);
  } catch (error) {
    const fileError = error as NodeJS.ErrnoException;
    if (fileError.code !== 'ENOENT') {
      throw error;
    }
  }
}

async function removeFileAndPruneAncestors(rootPath: string, targetPath: string | null): Promise<void> {
  if (!targetPath) {
    return;
  }

  await removeFileIfPresent(targetPath);

  let currentDirectory = path.dirname(targetPath);
  const resolvedRoot = path.resolve(rootPath);

  while (currentDirectory.startsWith(resolvedRoot) && currentDirectory !== resolvedRoot) {
    try {
      await fsPromises.rmdir(currentDirectory);
    } catch (error) {
      const directoryError = error as NodeJS.ErrnoException;
      if (directoryError.code === 'ENOENT' || directoryError.code === 'ENOTEMPTY' || directoryError.code === 'EEXIST' || directoryError.code === 'EPERM' || directoryError.code === 'EBUSY') {
        return;
      }

      throw error;
    }

    currentDirectory = path.dirname(currentDirectory);
  }
}

async function removeDirectoryIfEmpty(targetPath: string | null): Promise<void> {
  if (!targetPath) {
    return;
  }

  try {
    await fsPromises.rmdir(targetPath);
  } catch (error) {
    const directoryError = error as NodeJS.ErrnoException;
    if (directoryError.code !== 'ENOENT' && directoryError.code !== 'ENOTEMPTY' && directoryError.code !== 'EEXIST' && directoryError.code !== 'EPERM' && directoryError.code !== 'EBUSY') {
      throw error;
    }
  }
}

async function removeDirectoryTree(targetPath: string | null): Promise<void> {
  if (!targetPath) {
    return;
  }

  try {
    await fsPromises.rm(targetPath, { recursive: true, force: true });
  } catch (error) {
    const directoryError = error as NodeJS.ErrnoException;
    if (directoryError.code !== 'ENOENT') {
      throw error;
    }
  }
}

function isSameOrDescendantFolderPath(rootFolderPath: string, candidateFolderPath: string): boolean {
  return candidateFolderPath === rootFolderPath || candidateFolderPath.startsWith(`${rootFolderPath}/`);
}

function getParentFolderDisplayName(folderPath: string, parentNames?: Map<string, string>, sourceId?: number | null): string | null {
  const parentFolderPath = getParentRelativePath(folderPath);
  if (!parentFolderPath) return null;
  if (parentNames) return parentNames.get(parentFolderPath)?.trim() || getLeafPathName(parentFolderPath);
  const parentFolder = folderRepository.getByFolderPath(parentFolderPath, sourceId ?? undefined);
  return parentFolder?.name.trim() || getLeafPathName(parentFolderPath);
}

function getParentNamesBySource<T>(items: T[], getSourceId: (item: T) => number | null | undefined, getPath: (item: T) => string) {
  const pathsBySource = new Map<number | null | undefined, Set<string>>();
  for (const item of items) {
    const parent = getParentRelativePath(getPath(item));
    if (!parent) continue;
    const id = getSourceId(item);
    const paths = pathsBySource.get(id) ?? new Set<string>();
    paths.add(parent);
    pathsBySource.set(id, paths);
  }
  return new Map([...pathsBySource].map(([sourceId, paths]) => [sourceId, folderRepository.getNamesByFolderPaths([...paths], sourceId ?? undefined)]));
}

function buildVideoPlaybackUrl(id: number, policy: FeedImage['videoDeliveryPolicy'], shared = false): string | undefined {
  if (policy !== 'streaming') return;
  return (shared ? '/api/share/images/' : '/api/videos/') + id + '/playback';
}

function mapFeedImage(image: IndexedFeedImage, derivativeVersion = getDerivativeAssetVersion(), parentNames?: Map<string, string>): FeedImage {
  const { playbackStrategy, videoDeliveryPolicy, fileSize, placeId, placeSlug, placeName, placeKind, placeIsApproximate, isSaved, mediaItems, itemCount, ...rest } = image as any;
  const representativeMediaItem = mediaItems?.[0];
  const representativeImageId = representativeMediaItem?.imageId ?? rest.id;
  const videoPlaybackSource = getVideoPlaybackSource({
    mediaType: rest.mediaType,
    filename: rest.filename,
    fileSize,
    width: rest.width,
    height: rest.height,
    playbackStrategy
  });
  return {
    ...rest,
    canWriteOriginals: rest.canWriteOriginals === undefined ? undefined : Boolean(rest.canWriteOriginals),
    originalDownloadsAllowed: rest.originalDownloadsAllowed === undefined ? true : Boolean(rest.originalDownloadsAllowed),
    postType: rest.postType ?? 'single',
    carouselTitle: rest.postType === 'carousel' && rest.sourcePath ? getLeafPathName(rest.sourcePath) : null,
    isAnimated: Boolean(rest.isAnimated),
    isSaved: Boolean(isSaved),
    folderParentName: rest.sourceKind === 'immich' ? null : getParentFolderDisplayName(rest.folderPath, parentNames, rest.sourceId),
    folderBreadcrumb: rest.sourceKind === 'immich' ? 'Immich' : [rest.sourceName && rest.sourceName !== 'Primary gallery' ? rest.sourceName : null, getPathBreadcrumb(rest.folderPath)].filter(Boolean).join(' / ') || null,
    thumbnailUrl: toPublicMediaUrl('/thumbnails', rest.thumbnailUrl, derivativeVersion),
    previewUrl: buildPreviewUrl({
      id: representativeImageId,
      mediaType: rest.mediaType,
      previewUrl: rest.previewUrl,
      videoPlaybackSource
    }, false, derivativeVersion),
    videoPlaybackSource: videoPlaybackSource ?? undefined,
    videoPlaybackUrl: buildVideoPlaybackUrl(representativeImageId, videoDeliveryPolicy),
    place: mapPlaceSummaryFromRow({ placeId, placeSlug, placeName, placeKind, placeIsApproximate }),
    mediaItems: (mediaItems ?? []).map((item: any) => {
      const itemPlaybackSource = getVideoPlaybackSource({
        mediaType: item.mediaType,
        filename: item.filename,
        fileSize: item.fileSize,
        width: item.width,
        height: item.height,
        playbackStrategy: item.playbackStrategy
      });
      return {
        imageId: item.imageId,
        position: item.position,
        filename: item.filename,
        mediaType: item.mediaType,
        width: item.width,
        height: item.height,
        durationMs: item.durationMs,
        isAnimated: Boolean(item.isAnimated),
        thumbnailUrl: toPublicMediaUrl('/thumbnails', item.thumbnailUrl, derivativeVersion),
        previewUrl: buildPreviewUrl({
          id: item.imageId,
          mediaType: item.mediaType,
          previewUrl: item.previewUrl,
          videoPlaybackSource: itemPlaybackSource
        }, false, derivativeVersion),
        originalUrl: buildOriginalUrl(item.imageId),
        playbackStrategy: item.playbackStrategy ?? 'preview',
        videoPlaybackSource: itemPlaybackSource ?? undefined,
        videoPlaybackUrl: buildVideoPlaybackUrl(item.imageId, item.videoDeliveryPolicy),
        mimeType: item.mimeType,
        fileSize: item.fileSize,
        relativePath: item.relativePath,
        exif: item.exif ?? null
      };
    }),
    itemCount: itemCount ?? (mediaItems ? mediaItems.length : 1)
  };
}

function resolvePostRecord(id: number, isLegacyImageAlias = false): PostRecord | undefined {
  if (isLegacyImageAlias) {
    return postRepository.findByImageId(id);
  }
  return postRepository.findById(id);
}

function isCoverPost(postId: number): boolean {
  return postRepository.isExplicitFolderCover(postId);
}

function mapSharedMediaItem(item: PostMediaItem, derivativeVersion: string | null): PostMediaItem {
  return {
    imageId: item.imageId,
    position: item.position,
    filename: item.filename,
    mediaType: item.mediaType,
    width: item.width,
    height: item.height,
    durationMs: item.durationMs,
    isAnimated: Boolean(item.isAnimated),
    thumbnailUrl: buildShareThumbnailUrl(item.imageId, derivativeVersion),
    previewUrl: buildSharePreviewUrl(item.imageId, derivativeVersion),
    videoPlaybackUrl: buildVideoPlaybackUrl(item.imageId, item.videoDeliveryPolicy, true),
    playbackStrategy: item.playbackStrategy ?? 'preview',
    videoPlaybackSource: getVideoPlaybackSource({
      mediaType: item.mediaType,
      filename: item.filename,
      fileSize: item.fileSize,
      width: item.width,
      height: item.height,
      playbackStrategy: item.playbackStrategy
    }, 'share') ?? undefined,
    mimeType: item.mimeType,
    fileSize: item.fileSize
  };
}

function mapSharedFeedImage(image: IndexedFeedImage, derivativeVersion = getDerivativeAssetVersion()): SharedFeedItem {
  const mediaItems = image.mediaItems ?? [];
  const representativeImageId = mediaItems[0]?.imageId ?? image.id;
  return {
    id: image.id,
    folderId: image.folderId,
    folderSlug: image.folderSlug,
    folderName: image.folderName,
    filename: image.filename,
    caption: image.caption,
    carouselTitle: image.postType === 'carousel' && image.sourcePath ? getLeafPathName(image.sourcePath) : null,
    width: image.width,
    height: image.height,
    mediaType: image.mediaType,
    durationMs: image.durationMs,
    isAnimated: Boolean(image.isAnimated),
    thumbnailUrl: buildShareThumbnailUrl(representativeImageId, derivativeVersion),
    previewUrl: buildSharePreviewUrl(representativeImageId, derivativeVersion),
    videoPlaybackUrl: buildVideoPlaybackUrl(representativeImageId, image.videoDeliveryPolicy, true),
    videoPlaybackSource: getVideoPlaybackSource({
      mediaType: image.mediaType,
      filename: image.filename,
      fileSize: image.fileSize,
      width: image.width,
      height: image.height,
      playbackStrategy: image.playbackStrategy
    }, 'share') ?? undefined,
    sortTimestamp: image.sortTimestamp,
    postType: image.postType ?? 'single',
    itemCount: image.itemCount ?? (mediaItems.length || 1),
    mediaItems: mediaItems.map((item) => mapSharedMediaItem(item, derivativeVersion))
  };
}

function mapImageDetail(image: IndexedImageDetail, derivativeVersion = getDerivativeAssetVersion()): ImageDetail {
  const { playbackStrategy, videoDeliveryPolicy, exifJson, placeId, placeSlug, placeName, placeKind, placeIsApproximate, isSaved, mediaItems, itemCount, ...rest } = image as any;
  const useOriginalForImages = appConfig.imageDetailSource === 'original'
    && !isHeicFile(rest.filename)
    && !isHeicMimeType(rest.mimeType);
  const representativeImageId = mediaItems?.[0]?.imageId ?? rest.id;
  const videoPlaybackSource = getVideoPlaybackSource({
    mediaType: rest.mediaType,
    filename: rest.filename,
    fileSize: rest.fileSize,
    width: rest.width,
    height: rest.height,
    playbackStrategy
  });
  return {
    ...rest,
    canWriteOriginals: rest.canWriteOriginals === undefined ? undefined : Boolean(rest.canWriteOriginals),
    originalDownloadsAllowed: rest.originalDownloadsAllowed === undefined ? true : Boolean(rest.originalDownloadsAllowed),
    postType: rest.postType ?? 'single',
    carouselTitle: rest.postType === 'carousel' && rest.sourcePath ? getLeafPathName(rest.sourcePath) : null,
    isAnimated: Boolean(rest.isAnimated),
    isSaved: Boolean(isSaved),
    exif: deserializeImageExifData(exifJson),
    folderParentName: rest.sourceKind === 'immich' ? null : getParentFolderDisplayName(rest.folderPath, undefined, rest.sourceId),
    folderBreadcrumb: rest.sourceKind === 'immich' ? 'Immich' : [rest.sourceName && rest.sourceName !== 'Primary gallery' ? rest.sourceName : null, getPathBreadcrumb(rest.folderPath)].filter(Boolean).join(' / ') || null,
    thumbnailUrl: toPublicMediaUrl('/thumbnails', rest.thumbnailUrl, derivativeVersion),
    previewUrl: buildPreviewUrl({
      id: representativeImageId,
      mediaType: rest.mediaType,
      previewUrl: rest.previewUrl,
      videoPlaybackSource
    }, useOriginalForImages, derivativeVersion),
    originalUrl: buildOriginalUrl(representativeImageId),
    playbackStrategy,
    videoPlaybackSource: videoPlaybackSource ?? undefined,
    videoPlaybackUrl: buildVideoPlaybackUrl(representativeImageId, videoDeliveryPolicy),
    place: mapPlaceSummaryFromRow({ placeId, placeSlug, placeName, placeKind, placeIsApproximate }),
    mediaItems: (mediaItems ?? []).map((item: any) => {
      const itemPlaybackSource = getVideoPlaybackSource({
        mediaType: item.mediaType,
        filename: item.filename,
        fileSize: item.fileSize,
        width: item.width,
        height: item.height,
        playbackStrategy: item.playbackStrategy
      });
      return {
        imageId: item.imageId,
        position: item.position,
        filename: item.filename,
        mediaType: item.mediaType,
        width: item.width,
        height: item.height,
        durationMs: item.durationMs,
        isAnimated: Boolean(item.isAnimated),
        thumbnailUrl: toPublicMediaUrl('/thumbnails', item.thumbnailUrl, derivativeVersion),
        previewUrl: buildPreviewUrl({
          id: item.imageId,
          mediaType: item.mediaType,
          previewUrl: item.previewUrl,
          videoPlaybackSource: itemPlaybackSource
        }, false, derivativeVersion),
        originalUrl: buildOriginalUrl(item.imageId),
        playbackStrategy: item.playbackStrategy ?? 'preview',
        videoPlaybackSource: itemPlaybackSource ?? undefined,
        videoPlaybackUrl: buildVideoPlaybackUrl(item.imageId, item.videoDeliveryPolicy),
        mimeType: item.mimeType,
        fileSize: item.fileSize,
        relativePath: item.relativePath,
        exif: item.exif ?? null
      };
    }),
    itemCount: itemCount ?? (mediaItems ? mediaItems.length : 1)
  };
}

function mapSharedImageDetail(image: IndexedImageDetail, derivativeVersion = getDerivativeAssetVersion()): SharedImageDetail {
  const mediaItems = image.mediaItems ?? [];
  const representativeImageId = mediaItems[0]?.imageId ?? image.id;
  return {
    id: image.id,
    folderId: image.folderId,
    folderSlug: image.folderSlug,
    folderName: image.folderName,
    filename: image.filename,
    caption: image.caption,
    carouselTitle: image.postType === 'carousel' && image.sourcePath ? getLeafPathName(image.sourcePath) : null,
    mediaType: image.mediaType,
    mimeType: image.mimeType,
    width: image.width,
    height: image.height,
    durationMs: image.durationMs,
    isAnimated: Boolean(image.isAnimated),
    thumbnailUrl: buildShareThumbnailUrl(representativeImageId, derivativeVersion),
    previewUrl: buildSharePreviewUrl(representativeImageId, derivativeVersion),
    videoPlaybackUrl: buildVideoPlaybackUrl(representativeImageId, image.videoDeliveryPolicy, true),
    videoPlaybackSource: getVideoPlaybackSource({
      mediaType: image.mediaType,
      filename: image.filename,
      fileSize: image.fileSize,
      width: image.width,
      height: image.height,
      playbackStrategy: image.playbackStrategy
    }, 'share') ?? undefined,
    sortTimestamp: image.sortTimestamp,
    nextImageId: image.nextImageId,
    previousImageId: image.previousImageId,
    postType: image.postType ?? 'single',
    itemCount: image.itemCount ?? (mediaItems.length || 1),
    mediaItems: mediaItems.map((item) => mapSharedMediaItem(item, derivativeVersion))
  };
}

function mapTrashImage(image: IndexedTrashImage, derivativeVersion = getDerivativeAssetVersion()): TrashImage {
  const mapped = mapFeedImage(image as IndexedFeedImage, derivativeVersion);
  return {
    ...mapped,
    trashedAt: image.trashedAt
  };
}

function buildFolderSummaries(folders: FolderSummaryRecord[]) {
  const parentNames = getParentNamesBySource(folders, folder => folder.source_id, folder => folder.folder_path);
  const derivativeVersion = getDerivativeAssetVersion();
  return folders.map((folder) => buildFolderSummary(folder, parentNames.get(folder.source_id), derivativeVersion));
}

function folderSourceMetadata(folder: FolderSummaryRecord) {
  return {
    sourceId: folder.source_id,
    sourceKind: folder.source_kind,
    sourceName: folder.source_name,
    canDeleteSourceFolder: folder.source_managed_by === 'environment',
    canWriteOriginals: folder.can_write_originals === undefined ? undefined : Boolean(folder.can_write_originals)
  };
}

function folderBreadcrumb(folder: FolderSummaryRecord): string | null {
  if (folder.source_kind === 'immich') return 'Immich';
  return [folder.source_managed_by === 'settings' ? folder.source_name : null, getPathBreadcrumb(folder.folder_path)].filter(Boolean).join(' / ') || null;
}

function buildFolderSummary(folder: FolderSummaryRecord, parentNames?: Map<string, string>, derivativeVersion = getDerivativeAssetVersion()) {
  const hasPreloadedAvatarSummary =
    Object.hasOwn(folder, 'summary_avatar_image_id') || Object.hasOwn(folder, 'summary_avatar_thumbnail_path');

  if (hasPreloadedAvatarSummary) {
    return {
      ...folderSourceMetadata(folder),
    id: folder.id,
      slug: folder.slug,
      name: folder.name,
      description: folder.description,
      parentFolderName: folder.source_kind === 'immich' ? null : getParentFolderDisplayName(folder.folder_path, parentNames, folder.source_id),
      folderPath: folder.folder_path,
      breadcrumb: folderBreadcrumb(folder),
      imageCount: folder.image_count,
      postCount: folder.post_count,
      videoCount: folder.video_count,
      latestImageMtimeMs: folder.latest_image_mtime_ms,
      hasAvatarStory: Boolean(folder.has_avatar_story),
      avatarImageId: folder.summary_avatar_image_id ?? null,
      avatarUrl: folder.summary_avatar_thumbnail_path
        ? toPublicMediaUrl('/thumbnails', folder.summary_avatar_thumbnail_path, derivativeVersion)
        : null
    };
  }

  const preferredAvatarImageId = folder.avatar_image_id ?? imageRepository.getLatestFolderImageId(folder.id);
  let avatar = preferredAvatarImageId ? imageRepository.getImageDetail(preferredAvatarImageId, undefined, true) : undefined;

  if (!avatar) {
    const fallbackAvatarImageId = imageRepository.getLatestFolderImageId(folder.id);
    avatar = fallbackAvatarImageId ? imageRepository.getImageDetail(fallbackAvatarImageId, undefined, true) : undefined;
  }

  return {
    ...folderSourceMetadata(folder),
    id: folder.id,
    slug: folder.slug,
    name: folder.name,
    description: folder.description,
    parentFolderName: folder.source_kind === 'immich' ? null : getParentFolderDisplayName(folder.folder_path, parentNames, folder.source_id),
    folderPath: folder.folder_path,
    breadcrumb: folderBreadcrumb(folder),
    imageCount: folder.image_count,
    postCount: folder.post_count,
    videoCount: folder.video_count,
    latestImageMtimeMs: folder.latest_image_mtime_ms,
    hasAvatarStory: Boolean(folder.has_avatar_story),
    avatarImageId: avatar?.id ?? null,
    avatarUrl: avatar ? mapImageDetail(avatar, derivativeVersion).thumbnailUrl : null
  };
}

function buildSharedFolderSummary(folder: FolderSummaryRecord): SharedFolderSummary {
  const derivativeVersion = getDerivativeAssetVersion();
  const summary = buildFolderSummary(folder);

  return {
    id: summary.id,
    slug: summary.slug,
    name: summary.name,
    description: summary.description,
    imageCount: summary.imageCount,
    postCount: summary.postCount,
    videoCount: summary.videoCount,
    avatarThumbnailUrl: summary.avatarImageId ? buildShareThumbnailUrl(summary.avatarImageId, derivativeVersion) : null,
    sortTimestamp: summary.latestImageMtimeMs ?? 0
  };
}

function mapFeedImageForOwnerFolder(
  image: IndexedFeedImage,
  ownerFolder: ReturnType<typeof buildFolderSummary>,
  derivativeVersion = getDerivativeAssetVersion()
): FeedImage {
  return {
    ...mapFeedImage(image, derivativeVersion),
    folderId: ownerFolder.id,
    folderSlug: ownerFolder.slug,
    folderName: ownerFolder.name,
    folderParentName: ownerFolder.parentFolderName,
    folderPath: ownerFolder.folderPath,
    folderBreadcrumb: ownerFolder.breadcrumb
  };
}

function formatStoryDateContext(timestamp: number | null): string {
  if (timestamp === null) {
    return 'No recent activity';
  }

  return `Latest ${new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  }).format(new Date(timestamp))}`;
}

function formatMonthDay(date: Date): string {
  return new Intl.DateTimeFormat(undefined, { month: 'long', day: 'numeric' }).format(date);
}

function formatShortRange(startDate: Date, endDate: Date): string {
  const sameMonth = startDate.getMonth() === endDate.getMonth();
  const sameYear = startDate.getFullYear() === endDate.getFullYear();

  if (sameMonth && sameYear) {
    const month = new Intl.DateTimeFormat(undefined, { month: 'short' }).format(startDate);
    return `${month} ${startDate.getDate()}-${endDate.getDate()}, ${startDate.getFullYear()}`;
  }

  return `${new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(startDate)} to ${new Intl.DateTimeFormat(
    undefined,
    {
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    }
  ).format(endDate)}`;
}

function formatMonthYear(date: Date): string {
  return new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' }).format(date);
}

function mapFeedItems(items: IndexedFeedImage[], derivativeVersion = getDerivativeAssetVersion()): FeedImage[] {
  const parentNames = getParentNamesBySource(items, item => item.sourceId, item => item.folderPath);
  const metadata = new Map(folderRepository.getFeedFolderMetadata([...new Set(items.map((item) => item.folderId))]).map((folder) => [folder.id, folder]));
  return items.map((item) => {
    const folder = metadata.get(item.folderId);
    return {
      ...mapFeedImage(item, derivativeVersion, parentNames.get(item.sourceId)),
      folderAvatarUrl: folder?.thumbnail_path ? toPublicMediaUrl('/thumbnails', folder.thumbnail_path, derivativeVersion) : null,
      folderHasAvatarStory: Boolean(folder?.has_avatar_story)
    };
  });
}

function mapCollectionSummary(collection: CollectionSummaryRecord, derivativeVersion = getDerivativeAssetVersion()) {
  const previewImages = collection.preview_image_ids
    ? collection.preview_image_ids
      .split(',')
      .map((value) => Number.parseInt(value, 10))
      .filter((value, index, values) => Number.isInteger(value) && value > 0 && values.indexOf(value) === index)
      .map((id) => {
        const previewDetail = imageRepository.getImageDetail(id, undefined, false);
        return previewDetail ? mapImageDetail(previewDetail, derivativeVersion) : null;
      })
      .filter((image): image is ImageDetail => image !== null)
    : [];
  const coverImage = previewImages[0]
    ?? (collection.cover_image_id
      ? (() => {
          const coverDetail = imageRepository.getImageDetail(collection.cover_image_id, undefined, false);
          return coverDetail ? mapImageDetail(coverDetail, derivativeVersion) : null;
        })()
      : null);

  return {
    id: collection.id,
    slug: collection.slug,
    name: collection.name,
    isDefault: collection.is_default === 1,
    itemCount: collection.item_count,
    coverImage,
    previewImages,
    createdAt: collection.created_at,
    updatedAt: collection.updated_at
  };
}

function mapCollectionMembership(collection: CollectionMembershipRecord, derivativeVersion = getDerivativeAssetVersion()) {
  return {
    ...mapCollectionSummary(collection, derivativeVersion),
    containsImage: collection.contains_image === 1
  };
}

function buildPaginatedPayload(items: FeedImage[], page: number, limit: number, total: number) {
  return {
    items,
    page,
    limit,
    total,
    hasMore: page * limit < total
  };
}

function buildTrashPaginatedPayload(items: TrashImage[], page: number, limit: number, total: number) {
  return {
    items,
    page,
    limit,
    total,
    hasMore: page * limit < total
  };
}

function sliceItemsForPage(items: FeedImage[], page: number, limit: number): FeedImage[] {
  const offset = (page - 1) * limit;
  return items.slice(offset, offset + limit);
}

function filterExcludedFeedItems(items: FeedImage[], excludedImageIds: Set<number>): FeedImage[] {
  if (excludedImageIds.size === 0) {
    return items;
  }

  return items.filter((item) => !excludedImageIds.has(item.id));
}

function limitHighlightItems(items: FeedImage[], minimumImageCount: number, excludedImageIds: Set<number>): FeedImage[] {
  const cappedItems = items.slice(0, HIGHLIGHT_CAPSULE_MAX_ITEMS);
  if (excludedImageIds.size === 0) {
    return cappedItems;
  }

  const filteredItems = filterExcludedFeedItems(items, excludedImageIds).slice(0, HIGHLIGHT_CAPSULE_MAX_ITEMS);
  return filteredItems.length >= minimumImageCount ? filteredItems : cappedItems;
}

function buildStaticCapsuleDefinition(
  capsule: Pick<FeedCapsuleDefinition, 'id' | 'title' | 'subtitle' | 'dateContext' | 'minimumImageCount'>,
  items: FeedImage[]
): FeedCapsuleDefinition {
  const cappedItems = items.slice(0, HIGHLIGHT_CAPSULE_MAX_ITEMS);

  return {
    ...capsule,
    count: () => cappedItems.length,
    list: (page, limit) => sliceItemsForPage(cappedItems, page, limit)
  };
}

function listDiversifiedModeItems(
  total: number,
  page: number,
  limit: number,
  loadBatch: (offset: number, limit: number) => FeedImage[]
): FeedImage[] {
  if (total === 0) {
    return [];
  }

  const targetCount = Math.min(total, page * limit);
  const candidateLimit = Math.min(total, Math.max(targetCount * 12, 720), MAX_DIVERSIFIED_CANDIDATES);
  const candidates: FeedImage[] = [];
  let offset = 0;

  while (offset < candidateLimit) {
    const batch = loadBatch(offset, Math.min(DIVERSIFIED_FETCH_BATCH_SIZE, candidateLimit - offset));
    if (batch.length === 0) {
      break;
    }

    candidates.push(...batch);
    offset += batch.length;

    if (countFeedBursts(candidates) >= targetCount || batch.length < DIVERSIFIED_FETCH_BATCH_SIZE) {
      break;
    }
  }

  const diversified = diversifyFeedCandidates(candidates);
  return diversified.slice((page - 1) * limit, page * limit);
}

function createDailySeed(now = new Date()): number {
  return Number(`${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`);
}

function toCalendarDateParts(date: Date): CalendarDateParts {
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate()
  };
}

function getHighlightFeedOverlapImageIds(): Set<number> {
  const recentFeedItems = imageRepository.listRecentCandidates(0, HIGHLIGHT_FEED_OVERLAP_WINDOW);

  return new Set(recentFeedItems.map((item) => item.id));
}

function getRecentBatchHighlightItems(excludedImageIds: Set<number>): FeedImage[] {
  const candidates = imageRepository.listRecentCandidates(0, HIGHLIGHT_BATCH_CANDIDATE_LIMIT);
  const bursts = groupFeedBursts(candidates)
    .filter((burst) => burst.items.length >= 2)
    .slice(0, HIGHLIGHT_BATCH_COUNT * 2);
  const filteredBursts = bursts
    .map((burst) => ({
      ...burst,
      items: filterExcludedFeedItems(burst.items, excludedImageIds)
    }))
    .filter((burst) => burst.items.length >= 2)
    .slice(0, HIGHLIGHT_BATCH_COUNT);

  if (filteredBursts.length > 0) {
    return filteredBursts.flatMap((burst) => burst.items).slice(0, HIGHLIGHT_CAPSULE_MAX_ITEMS);
  }

  return bursts
    .slice(0, HIGHLIGHT_BATCH_COUNT)
    .flatMap((burst) => burst.items)
    .slice(0, HIGHLIGHT_CAPSULE_MAX_ITEMS);
}

function buildMomentRailDefinition(now = new Date()): FeedRailDefinition {
  const currentYear = now.getFullYear();
  const onThisDayKeys = [buildMonthDayKey(now)];
  const weekKeys = listMonthDayKeysAroundDate(now, THIS_WEEK_RADIUS_DAYS, THIS_WEEK_RADIUS_DAYS);
  const lastYearReference = new Date(now);
  lastYearReference.setFullYear(lastYearReference.getFullYear() - 1);
  const lastYearStart = new Date(lastYearReference);
  lastYearStart.setDate(lastYearStart.getDate() - LAST_YEAR_RADIUS_DAYS);
  lastYearStart.setHours(0, 0, 0, 0);
  const lastYearEnd = new Date(lastYearReference);
  lastYearEnd.setDate(lastYearEnd.getDate() + LAST_YEAR_RADIUS_DAYS);
  lastYearEnd.setHours(23, 59, 59, 999);
  const thisWeekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - THIS_WEEK_RADIUS_DAYS);
  const thisWeekEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate() + THIS_WEEK_RADIUS_DAYS);

  return {
    kind: 'moments',
    title: 'Moments',
    description: 'Memory capsules shaped by real capture dates from your library.',
    singularLabel: 'Moment',
    capsules: [
      {
        id: 'on-this-day',
        title: 'On This Day',
        subtitle: `${formatMonthDay(now)} across previous years`,
        dateContext: formatMonthDay(now),
        momentDate: {
          type: 'on-this-day',
          date: toCalendarDateParts(now)
        },
        minimumImageCount: 1,
        count: () => imageRepository.countByMonthDayKeys(onThisDayKeys, currentYear),
        list: (page, limit) => imageRepository.listByMonthDayKeys(onThisDayKeys, currentYear, page, limit)
      },
      {
        id: 'this-week-previous-years',
        title: 'This Week',
        subtitle: `${formatShortRange(thisWeekStart, thisWeekEnd)} from previous years`,
        dateContext: formatShortRange(thisWeekStart, thisWeekEnd),
        momentDate: {
          type: 'this-week-previous-years',
          startDate: toCalendarDateParts(thisWeekStart),
          endDate: toCalendarDateParts(thisWeekEnd)
        },
        minimumImageCount: 2,
        count: () => imageRepository.countByMonthDayKeys(weekKeys, currentYear),
        list: (page, limit) => imageRepository.listByMonthDayKeys(weekKeys, currentYear, page, limit)
      },
      {
        id: 'from-last-year',
        title: 'Last Year Around Now',
        subtitle: `A revisit to ${formatMonthYear(lastYearReference)}`,
        dateContext: formatShortRange(lastYearStart, lastYearEnd),
        momentDate: {
          type: 'from-last-year',
          referenceDate: toCalendarDateParts(lastYearReference),
          startDate: toCalendarDateParts(lastYearStart),
          endDate: toCalendarDateParts(lastYearEnd)
        },
        minimumImageCount: 1,
        count: () => imageRepository.countByEffectiveTimeRange(lastYearStart.getTime(), lastYearEnd.getTime()),
        list: (page, limit) => imageRepository.listByEffectiveTimeRange(lastYearStart.getTime(), lastYearEnd.getTime(), page, limit)
      }
    ]
  };
}

function buildHighlightRailDefinition(now = new Date()): FeedRailDefinition {
  const excludedImageIds = getHighlightFeedOverlapImageIds();
  const rediscoverCutoff = now.getTime() - REDISCOVER_MIN_AGE_MS;
  const dailySeed = createDailySeed(now);
  const highlightFetchLimit = HIGHLIGHT_CAPSULE_MAX_ITEMS + HIGHLIGHT_FEED_OVERLAP_WINDOW;
  const recentBatchItems = getRecentBatchHighlightItems(excludedImageIds);
  const forgottenFavoriteItems = limitHighlightItems(
    likeRepository.listLikedOlderThan(1, highlightFetchLimit, rediscoverCutoff),
    1,
    excludedImageIds
  );
  const deepCutItems = limitHighlightItems(
    listDiversifiedModeItems(imageRepository.countRediscover(rediscoverCutoff), 1, highlightFetchLimit, (offset, batchLimit) =>
      imageRepository.listRediscoverCandidates(offset, batchLimit, rediscoverCutoff)
    ),
    1,
    excludedImageIds
  );
  const luckyDipItems = limitHighlightItems(imageRepository.listRandom(1, highlightFetchLimit, dailySeed), 1, excludedImageIds);
  const recentBatchCount = groupFeedBursts(recentBatchItems).length;

  return {
    kind: 'highlights',
    title: 'Stories',
    description: 'Curated story-style sets from your library when capture dates are sparse or synthetic.',
    singularLabel: 'Story',
    capsules: [
      buildStaticCapsuleDefinition(
        {
          id: 'highlight-recent-batches',
          title: 'Recent Batches',
          subtitle: 'Latest runs gathered into one set',
          dateContext: `${recentBatchCount} batch${recentBatchCount === 1 ? '' : 'es'}`,
          minimumImageCount: 2
        },
        recentBatchItems
      ),
      buildStaticCapsuleDefinition(
        {
          id: 'highlight-forgotten-favorites',
          title: 'Forgotten Favorites',
          subtitle: 'Older liked posts worth another look',
          dateContext: 'Liked and older than 6 months',
          minimumImageCount: 1
        },
        forgottenFavoriteItems
      ),
      buildStaticCapsuleDefinition(
        {
          id: 'highlight-deep-cuts',
          title: 'Deep Cuts',
          subtitle: 'Older posts resurfaced from the archive',
          dateContext: 'Older than 6 months',
          minimumImageCount: 1
        },
        deepCutItems
      ),
      buildStaticCapsuleDefinition(
        {
          id: 'highlight-lucky-dip',
          title: 'Lucky Dip',
          subtitle: 'A playful mix from across the library',
          dateContext: 'Stable for today',
          minimumImageCount: 1
        },
        luckyDipItems
      )
    ]
  };
}

function materializeRailDefinition(definition: FeedRailDefinition) {
  const usedCoverImageIds = new Set<number>();
  const derivativeVersion = getDerivativeAssetVersion();

  return {
    ...definition,
    capsules: definition.capsules
      .map((capsule) => {
        const imageCount = capsule.count();
        if (imageCount < capsule.minimumImageCount) {
          return null;
        }

        const coverCandidates = capsule.list(1, RAIL_COVER_CANDIDATE_LIMIT);
        const coverImage = coverCandidates.find((image) => !usedCoverImageIds.has(image.id)) ?? coverCandidates[0];
        if (!coverImage) {
          return null;
        }

        usedCoverImageIds.add(coverImage.id);

        return {
          id: capsule.id,
          title: capsule.title,
          subtitle: capsule.subtitle,
          dateContext: capsule.dateContext,
          momentDate: capsule.momentDate,
          imageCount,
          coverImage: mapFeedImage(coverImage, derivativeVersion)
        };
      })
      .filter((capsule): capsule is NonNullable<typeof capsule> => capsule !== null)
  };
}

function getSelectedFeedRail(now = new Date()) {
  const totalImages = imageRepository.countFeed();
  const exifImages = imageRepository.countByTakenAtSource('exif');
  const preferMoments = shouldPreferMomentRail(totalImages, exifImages);
  const momentRail = materializeRailDefinition(buildMomentRailDefinition(now));
  const highlightRail = materializeRailDefinition(buildHighlightRailDefinition(now));

  if (preferMoments && momentRail.capsules.length > 0) {
    return momentRail;
  }

  if (highlightRail.capsules.length > 0) {
    return highlightRail;
  }

  return momentRail.capsules.length > 0 ? momentRail : highlightRail;
}

function buildFolderStoryRail(folder: FolderSummaryRecord): StoryRailPayload {
  const ownerFolder = buildFolderSummary(folder);
  const derivativeVersion = getDerivativeAssetVersion();
  const storyFolders = folderRepository.listOwnedStoryFolders(folder.id);
  const rootStoryFolder = storyFolders.find((entry) => entry.role === 'story_root') ?? null;
  const highlightStoryFolders = storyFolders.filter((entry) => entry.role === 'story_capsule');

  const rootStoryCapsule = rootStoryFolder ? buildStoryRailCapsule(rootStoryFolder, ownerFolder, derivativeVersion) : null;
  const highlightCapsules = highlightStoryFolders
    .map((storyFolder) => buildStoryRailCapsule(storyFolder, ownerFolder, derivativeVersion))
    .filter((capsule): capsule is StoryRailCapsule => capsule !== null)
    .sort((left, right) => {
      if (left.latestActivityTimestamp !== right.latestActivityTimestamp) {
        return right.latestActivityTimestamp - left.latestActivityTimestamp;
      }

      return left.title.localeCompare(right.title, undefined, { sensitivity: 'base' });
    });
  const avatarStoryCapsule = rootStoryCapsule ?? buildFallbackAvatarStoryCapsule(ownerFolder, derivativeVersion);
  const items = avatarStoryCapsule ? [avatarStoryCapsule, ...highlightCapsules] : highlightCapsules;

  return {
    railKind: 'stories',
    railTitle: 'Stories',
    railDescription: `Stories and highlights for ${folder.name}.`,
    railSingularLabel: 'Story',
    hasAvatarStory: avatarStoryCapsule !== null,
    avatarStoryId: avatarStoryCapsule?.id ?? null,
    items,
    highlights: highlightCapsules
  };
}

function buildStoryRailCapsule(
  storyFolder: FolderRecord,
  ownerFolder: ReturnType<typeof buildFolderSummary>,
  derivativeVersion: string | null
): StoryRailCapsule | null {
  const imageCount = imageRepository.countStoryMediaByFolder(storyFolder.id);
  if (imageCount === 0) {
    return null;
  }

  const coverImage = imageRepository.listStoryFolderImages(storyFolder.id, 1, 1)[0];
  if (!coverImage) {
    return null;
  }

  const latestActivityTimestamp = imageRepository.getLatestEffectiveTimestampByFolder(storyFolder.id) ?? 0;
  const presentation = storyFolder.role === 'story_root' ? 'avatar' as const : 'highlight' as const;

  return {
    id: storyFolder.slug,
    title: presentation === 'avatar' ? ownerFolder.name : storyFolder.name,
    subtitle: presentation === 'avatar' ? `${ownerFolder.name} story set` : 'Profile highlight',
    dateContext: formatStoryDateContext(latestActivityTimestamp),
    imageCount,
    coverImage: mapFeedImageForOwnerFolder(coverImage, ownerFolder, derivativeVersion),
    presentation,
    latestActivityTimestamp
  };
}

function buildFallbackAvatarStoryCapsule(
  ownerFolder: ReturnType<typeof buildFolderSummary>,
  derivativeVersion: string | null
): StoryRailCapsule | null {
  const imageCount = Math.min(imageRepository.countStoryCapsuleMediaByOwnerFolder(ownerFolder.id), FALLBACK_AVATAR_STORY_LIMIT);
  if (imageCount === 0) {
    return null;
  }

  const coverImage = imageRepository.listStoryCapsuleImagesByOwnerFolder(ownerFolder.id, 1, 1)[0];
  if (!coverImage) {
    return null;
  }

  const latestActivityTimestamp = coverImage.takenAt ?? coverImage.sortTimestamp;

  return {
    id: FALLBACK_AVATAR_STORY_ID,
    title: ownerFolder.name,
    subtitle: 'Latest from highlights',
    dateContext: formatStoryDateContext(latestActivityTimestamp),
    imageCount,
    coverImage: mapFeedImageForOwnerFolder(coverImage, ownerFolder, derivativeVersion),
    presentation: 'avatar',
    latestActivityTimestamp
  };
}

function listFallbackAvatarStoryItems(
  ownerFolder: ReturnType<typeof buildFolderSummary>,
  page: number,
  limit: number,
  derivativeVersion = getDerivativeAssetVersion()
) {
  const total = Math.min(imageRepository.countStoryCapsuleMediaByOwnerFolder(ownerFolder.id), FALLBACK_AVATAR_STORY_LIMIT);
  const offset = (page - 1) * limit;
  const remaining = Math.max(total - offset, 0);
  const items =
    remaining > 0
      ? imageRepository
          .listStoryCapsuleImagesByOwnerFolder(ownerFolder.id, page, Math.min(limit, remaining))
          .map((image) => mapFeedImageForOwnerFolder(image, ownerFolder, derivativeVersion))
      : [];

  return {
    total,
    items
  };
}

function mediaIndexAvailable(): boolean {
  if (storageService.getState().libraryAvailable) return true;
  return Boolean(databaseManager.connection.prepare("SELECT 1 FROM media_sources WHERE kind='immich' AND enabled=1 AND status!='revoked' LIMIT 1").get());
}

export const galleryService = {
  getFeed(page: number, limit: number, mode: FeedMode = 'random', randomSeed?: number) {
    if (!mediaIndexAvailable()) {
      return {
        mode,
        items: [],
        page,
        limit,
        total: 0,
        hasMore: false
      };
    }

    if (mode === 'random') {
      const total = imageRepository.countFeed();
      const seed = Number.isFinite(randomSeed)
        ? Number(randomSeed)
        : Number(new Date().toISOString().slice(0, 10).replaceAll('-', ''));

      return {
        mode,
        ...buildPaginatedPayload(mapFeedItems(imageRepository.listRandom(page, limit, seed)), page, limit, total)
      };
    }

    if (mode === 'rediscover') {
      const cutoffTimestamp = Date.now() - REDISCOVER_MIN_AGE_MS;
      const total = imageRepository.countRediscover(cutoffTimestamp);
      const items = listDiversifiedModeItems(total, page, limit, (offset, batchLimit) =>
        imageRepository.listRediscoverCandidates(offset, batchLimit, cutoffTimestamp)
      );

      return {
        mode,
        ...buildPaginatedPayload(mapFeedItems(items), page, limit, total)
      };
    }

    const total = imageRepository.countFeed();
    const offset = (page - 1) * limit;
    const items = imageRepository.listRecentCandidates(offset, limit);

    return {
      mode,
      ...buildPaginatedPayload(mapFeedItems(items), page, limit, total)
    };
  },

  getReels(
    page: number,
    limit: number,
    mode: ReelsFeedMode = 'recommended',
    seed?: number,
    signals: ReelAffinitySignals = {},
    cursorValue?: string | null
  ) {
    const buildEmptyPayload = () => ({
      mode,
      items: [],
      page,
      limit,
      total: 0,
      hasMore: false,
      nextCursor: null
    });

    if (!mediaIndexAvailable()) {
      return buildEmptyPayload();
    }

    const normalizedSignals = normalizeReelAffinitySignals(signals);
    const signalsHash = mode === 'recommended' ? getReelSignalsFingerprint(normalizedSignals) : '';
    const cursor = cursorValue ? decodeReelCursor(cursorValue) : null;

    if (cursorValue && !cursor) {
      throw new Error('Invalid Reels cursor.');
    }

    const usesImplicitSeed = seed === undefined || seed === null;
    const sessionSeed =
      mode === 'recent'
        ? null
        : usesImplicitSeed && cursor?.seed !== null && cursor?.seed !== undefined
          ? cursor.seed
          : resolveReelsSessionSeed(seed);

    if (
      cursor &&
      (cursor.mode !== mode || cursor.seed !== sessionSeed || cursor.signalsHash !== signalsHash)
    ) {
      throw new Error('Reels cursor does not match the current session.');
    }

    const requestedPage = cursor?.page ?? page;
    const offset = cursor?.offset ?? (page - 1) * limit;

    if (mode === 'recent') {
      const total = measureOperation('reels.count', () => imageRepository.countVisibleVideos());
      if (total === 0) {
        return buildEmptyPayload();
      }

      const rows = measureOperation('reels.candidate_selection', () =>
        cursor?.after
          ? imageRepository.listRecentVideosAfter(cursor.after.sortTimestamp, cursor.after.id, limit + 1)
          : imageRepository.listRecentVideos(offset, limit + 1)
      );
      const hasMore = rows.length > limit;
      const pageItems = rows.slice(0, limit);
      const lastItem = pageItems.at(-1);

      return {
        mode,
        items: mapFeedItems(pageItems),
        page: requestedPage,
        limit,
        total,
        hasMore,
        nextCursor:
          hasMore && lastItem
            ? encodeReelCursor({
                mode,
                seed: null,
                signalsHash: '',
                page: requestedPage + 1,
                offset: requestedPage * limit,
                after: {
                  sortTimestamp: lastItem.sortTimestamp,
                  id: lastItem.id
                }
              })
            : null
      };
    }

    if (mode === 'random') {
      const total = measureOperation('reels.count', () => imageRepository.countVisibleVideos());
      if (total === 0) {
        return buildEmptyPayload();
      }

      const items = measureOperation('reels.candidate_selection', () =>
        imageRepository.listRandomVideos(offset, limit, sessionSeed ?? 0)
      );
      const hasMore = offset + items.length < total;

      return {
        mode,
        items: mapFeedItems(items),
        page: requestedPage,
        limit,
        total,
        hasMore,
        nextCursor: hasMore
          ? encodeReelCursor({
              mode,
              seed: sessionSeed,
              signalsHash: '',
              page: requestedPage + 1,
              offset: offset + limit,
              after: null
            })
          : null
      };
    }

    const folderSlugs = [
      normalizedSignals.lastOpenedFolderSlug ?? null,
      ...(normalizedSignals.recentOpenedFolderSlugs ?? [])
    ].filter((slug): slug is string => typeof slug === 'string' && slug.length > 0);
    const candidates = measureOperation('reels.candidate_selection', () =>
      imageRepository.listRecommendedVideoCandidates(sessionSeed ?? 0, folderSlugs)
    );
    const queue = measureOperation('reels.ranking', () =>
      buildReelQueue(candidates, sessionSeed ?? 0, normalizedSignals)
    );
    const total = queue.length;

    if (total === 0) {
      return buildEmptyPayload();
    }

    const items = queue.slice(offset, offset + limit);
    const hasMore = offset + items.length < total;

    return {
      mode,
      items: mapFeedItems(items),
      page: requestedPage,
      limit,
      total,
      hasMore,
      nextCursor: hasMore
        ? encodeReelCursor({
            mode,
            seed: sessionSeed,
            signalsHash,
            page: requestedPage + 1,
            offset: offset + limit,
            after: null
          })
        : null
    };
  },

  searchMedia(query: string, page: number, limit: number) {
    if (!mediaIndexAvailable()) {
      return {
        items: [],
        page,
        limit,
        total: 0,
        hasMore: false
      };
    }

    const normalizedQuery = query.trim();
    if (normalizedQuery.length === 0) {
      return {
        items: [],
        page,
        limit,
        total: 0,
        hasMore: false
      };
    }

    const total = imageRepository.countVisibleSearch(normalizedQuery);
    const items = total > 0 ? imageRepository.listVisibleSearch(normalizedQuery, page, limit) : [];

    return buildPaginatedPayload(mapFeedItems(items), page, limit, total);
  },

  listMoments() {
    if (!mediaIndexAvailable()) {
      return {
        railKind: 'moments' as FeedRailKind,
        railTitle: 'Moments',
        railDescription: 'Memory capsules shaped by real capture dates from your library.',
        railSingularLabel: 'Moment',
        items: []
      };
    }

    const rail = getSelectedFeedRail(new Date());
    return {
      railKind: rail.kind,
      railTitle: rail.title,
      railDescription: rail.description,
      railSingularLabel: rail.singularLabel,
      items: rail.capsules
    };
  },

  getMomentFeed(id: string, page: number, limit: number) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const now = new Date();
    const rail = getSelectedFeedRail(now);
    const capsule = rail.capsules.find((entry) => entry.id === id);

    if (!capsule) {
      return null;
    }

    const definition = (rail.kind === 'moments' ? buildMomentRailDefinition(now) : buildHighlightRailDefinition(now)).capsules.find(
      (entry) => entry.id === id
    );
    if (!definition) {
      return null;
    }

    const total = definition.count();

    return {
      railKind: rail.kind,
      railTitle: rail.title,
      railDescription: rail.description,
      railSingularLabel: rail.singularLabel,
      moment: capsule,
      ...buildPaginatedPayload(mapFeedItems(definition.list(page, limit)), page, limit, total)
    };
  },

  listFolders() {
    if (!mediaIndexAvailable()) {
      return [];
    }

    return measureOperation('folders.summary_selection', () => buildFolderSummaries(folderRepository.getAllSummaries()));
  },

  listFolderDirectory(query: FolderDirectoryQuery) {
    if (!mediaIndexAvailable()) {
      return {
        items: [],
        page: query.page,
        limit: query.limit,
        total: 0,
        hasMore: false
      };
    }

    const { items, total } = measureOperation('folders.directory_selection', () =>
      folderRepository.listSummariesPage(query)
    );

    return {
      items: buildFolderSummaries(items),
      page: query.page,
      limit: query.limit,
      total,
      hasMore: query.page * query.limit < total
    };
  },

  listPlaces() {
    if (!mediaIndexAvailable()) {
      return [];
    }

    return placeRepository.list().map((place) => ({
      ...placeResolutionService.placeDetail(place, place.post_count)
    }));
  },

  getPlaceBySlug(slug: string) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const place = placeRepository.getBySlug(slug);
    if (!place) {
      return null;
    }

    return placeResolutionService.placeDetail(place, placeRepository.countVisibleImages(place.id));
  },

  getPlaceImages(slug: string, page: number, limit: number, mediaType?: MediaType) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const place = placeRepository.getBySlug(slug);
    if (!place) {
      return null;
    }

    const total = placeRepository.countVisibleImages(place.id, mediaType);
    const derivativeVersion = getDerivativeAssetVersion();

    return {
      place: placeResolutionService.placeDetail(place, total),
      items: imageRepository.listPlaceImages(place.id, page, limit, mediaType).map((image) => mapFeedImage(image, derivativeVersion)),
      page,
      limit,
      total,
      hasMore: page * limit < total
    };
  },

  getFolderBySlug(slug: string) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const folder = folderRepository.getSummaryBySlug(slug);
    if (!folder) {
      return null;
    }

    return buildFolderSummary(folder);
  },

  getSharedFolderBySlug(slug: string) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const folder = folderRepository.getSummaryBySlug(slug);
    if (!folder) {
      return null;
    }

    return buildSharedFolderSummary(folder);
  },

  updateFolderMetadata(slug: string, name: string, description: string | null) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    if (!folderRepository.getNormalBySlug(slug)) return null;
    folderRepository.updateMetadata(slug, name, description);
    const folder = folderRepository.getSummaryBySlug(slug);
    if (!folder) {
      return null;
    }

    return buildFolderSummary(folder);
  },

  updateImageCaption(id: number, caption: string | null, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || !isSourceVisible(post.source_id) || post.is_deleted || post.is_trashed) {
      return null;
    }

    const defaultFolderImageOrder = getDefaultFolderImageOrder();
    const existing = imageRepository.getImageDetail(post.id, undefined, false, defaultFolderImageOrder);
    if (!existing) {
      return null;
    }

    postRepository.updateCaption(post.id, caption);

    const updated = imageRepository.getImageDetail(post.id, undefined, false, defaultFolderImageOrder);
    return updated ? mapImageDetail(updated, getDerivativeAssetVersion()) : null;
  },

  setFolderAvatar(slug: string, imageId: number) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const folder = folderRepository.getNormalBySlug(slug);
    if (!folder) {
      return null;
    }

    const image = imageRepository.getById(imageId);
    const imageFolder = image ? folderRepository.getById(image.folder_id) : undefined;
    const belongsToFolder = Boolean(image && imageBelongsToFolder(image.id,folder.id)) || (
      imageFolder?.role === 'carousel_source' && imageFolder.carousel_owner_folder_id === folder.id
    );
    if (!image || !belongsToFolder || image.is_deleted !== 0 || image.is_trashed !== 0) {
      return null;
    }

    folderRepository.setAvatar(folder.id, imageId, 'manual');
    return true;
  },

  getFolderStories(slug: string) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const folder = folderRepository.getSummaryBySlug(slug);
    if (!folder) {
      return null;
    }

    return buildFolderStoryRail(folder);
  },

  getFolderStoryFeed(slug: string, storyId: string, page: number, limit: number) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const folder = folderRepository.getSummaryBySlug(slug);
    if (!folder) {
      return null;
    }

    const rail = buildFolderStoryRail(folder);
    const capsule = rail.items.find((entry) => entry.id === storyId);
    if (!capsule) {
      return null;
    }

    const ownerFolder = buildFolderSummary(folder);
    if (storyId === FALLBACK_AVATAR_STORY_ID) {
      const fallbackFeed = listFallbackAvatarStoryItems(ownerFolder, page, limit);

      return {
        railKind: 'stories' as const,
        railTitle: rail.railTitle,
        railDescription: rail.railDescription,
        railSingularLabel: rail.railSingularLabel,
        story: capsule,
        ...buildPaginatedPayload(fallbackFeed.items, page, limit, fallbackFeed.total)
      };
    }

    const storyFolder = folderRepository.getOwnedStoryFolderBySlug(folder.id, storyId);
    if (!storyFolder) {
      return null;
    }

    const derivativeVersion = getDerivativeAssetVersion();
    const total = imageRepository.countStoryMediaByFolder(storyFolder.id);
    const items = imageRepository
      .listStoryFolderImages(storyFolder.id, page, limit)
      .map((image) => mapFeedImageForOwnerFolder(image, ownerFolder, derivativeVersion));

    return {
      railKind: 'stories' as const,
      railTitle: rail.railTitle,
      railDescription: rail.railDescription,
      railSingularLabel: rail.railSingularLabel,
      story: capsule,
      ...buildPaginatedPayload(items, page, limit, total)
    };
  },

  getFolderImages(slug: string, page: number, limit: number, mediaType?: MediaType) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const folder = folderRepository.getSummaryBySlug(slug);
    if (!folder) {
      return null;
    }

    const total = imageRepository.countVisibleByFolder(folder.id, mediaType);
    const derivativeVersion = getDerivativeAssetVersion();
    const defaultFolderImageOrder = getDefaultFolderImageOrder();

    return {
      folder: buildFolderSummary(folder),
      items: imageRepository
        .listFolderImages(folder.id, page, limit, mediaType, defaultFolderImageOrder)
        .map((image) => mapFeedImage(isImmichSource(folder.source_id) ? { ...image,folderId:folder.id,folderSlug:folder.slug,folderName:folder.name,folderPath:folder.folder_path } : image, derivativeVersion)),
      page,
      limit,
      total,
      hasMore: page * limit < total
    };
  },

  getSharedFolderImages(slug: string, page: number, limit: number, mediaType?: MediaType) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const folder = folderRepository.getSummaryBySlug(slug);
    if (!folder) {
      return null;
    }

    const total = imageRepository.countVisibleByFolder(folder.id, mediaType);
    const derivativeVersion = getDerivativeAssetVersion();
    const defaultFolderImageOrder = getDefaultFolderImageOrder();

    return {
      folder: buildSharedFolderSummary(folder),
      items: imageRepository
        .listFolderImages(folder.id, page, limit, mediaType, defaultFolderImageOrder)
        .map((image) => ({ ...mapSharedFeedImage(image, derivativeVersion), folderId:folder.id,folderSlug:folder.slug,folderName:folder.name })),
      page,
      limit,
      total,
      hasMore: page * limit < total
    };
  },

  getImageDetail(id: number, mediaType?: MediaType, options: { isLegacyImageAlias?: boolean; folderSlug?: string } = {}) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || !isSourceVisible(post.source_id) || post.is_deleted || post.is_trashed) {
      return null;
    }

    const browsingFolder = options.folderSlug && isImmichSource(post.source_id) ? folderRepository.getNormalBySlug(options.folderSlug) : undefined;
    if (options.folderSlug && isImmichSource(post.source_id)) {
      const media = postRepository.listImageRecords(post.id)[0];
      if (!browsingFolder || browsingFolder.source_id !== post.source_id || !media || !imageBelongsToFolder(media.id,browsingFolder.id)) return null;
    }
    const defaultFolderImageOrder = getDefaultFolderImageOrder();
    let detail = imageRepository.getImageDetail(post.id, mediaType, false, defaultFolderImageOrder, browsingFolder?.id);
    if (!detail) {
      const avatarDetail = imageRepository.getImageDetail(post.id, mediaType, true, defaultFolderImageOrder);
      if (avatarDetail && avatarDetail.folderAvatarImageId === avatarDetail.id) {
        detail = avatarDetail;
      }
    }

    if (!detail) {
      return null;
    }

    if (browsingFolder) detail = {...detail,folderId:browsingFolder.id,folderSlug:browsingFolder.slug,folderName:browsingFolder.name,folderPath:browsingFolder.folder_path,folderAvatarImageId:browsingFolder.avatar_image_id};
    return mapImageDetail(detail, getDerivativeAssetVersion());
  },

  getSharedImageDetail(id: number, mediaType?: MediaType, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || !isSourceVisible(post.source_id) || post.is_deleted || post.is_trashed) {
      return null;
    }

    const defaultFolderImageOrder = getDefaultFolderImageOrder();
    const detail = imageRepository.getImageDetail(post.id, mediaType, false, defaultFolderImageOrder);
    if (!detail) {
      return null;
    }

    return mapSharedImageDetail(detail, getDerivativeAssetVersion());
  },

  getShareDerivativeImage(id: number): ImageRecord | null {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const image = imageRepository.getById(id);
    if (!image || image.is_deleted || image.is_trashed) {
      return null;
    }

    const folder = folderRepository.getById(image.folder_id);
    if (!folder) {
      return null;
    }

    if (folder.role === 'normal') return image;
    if (folder.role === 'carousel_source' && folder.carousel_owner_folder_id) {
      return { ...image, folder_id: folder.carousel_owner_folder_id };
    }
    return null;
  },

  getPlacesStatus() {
    return geodataService.getStatus();
  },

  async preparePlacesGeodata() {
    return geodataService.prepare();
  },

  rebuildPlaces() {
    return placeResolutionService.rebuildAssignments();
  },

  getTrashImages(page: number, limit: number) {
    if (!mediaIndexAvailable()) {
      return {
        items: [],
        page,
        limit,
        total: 0,
        hasMore: false
      };
    }

    const total = imageRepository.countTrashed();
    const derivativeVersion = getDerivativeAssetVersion();
    const items = imageRepository.listTrashed(page, limit).map((image) => mapTrashImage(image as IndexedTrashImage, derivativeVersion));

    return buildTrashPaginatedPayload(items, page, limit, total);
  },

  getCollections() {
    if (!mediaIndexAvailable()) {
      return {
        items: []
      };
    }

    const derivativeVersion = getDerivativeAssetVersion();
    return {
      items: collectionRepository.listSummaries().map((collection) => mapCollectionSummary(collection, derivativeVersion))
    };
  },

  getCollectionImages(slug: string, page: number, limit: number) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const collection = collectionRepository.getBySlug(slug);
    if (!collection) {
      return null;
    }

    const total = collectionRepository.countImages(slug);
    const derivativeVersion = getDerivativeAssetVersion();

    return {
      collection: mapCollectionSummary(
        collectionRepository.listSummaries().find((entry) => entry.slug === slug) ?? {
          ...collection,
          item_count: total,
          cover_image_id: null,
          cover_thumbnail_path: null,
          preview_image_ids: null
        },
        derivativeVersion
      ),
      ...buildPaginatedPayload(
        collectionRepository.listImages(slug, page, limit).map((image) => mapFeedImage(image, derivativeVersion)),
        page,
        limit,
        total
      )
    };
  },

  getImageCollections(id: number, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || !isSourceVisible(post.source_id) || post.is_deleted || post.is_trashed) {
      return null;
    }

    const derivativeVersion = getDerivativeAssetVersion();
    return {
      imageId: post.id,
      isSaved: collectionRepository.isImageSaved(post.id),
      items: collectionRepository.listMembershipsForImage(post.id).map((collection) => mapCollectionMembership(collection, derivativeVersion))
    };
  },

  createCollection(name: string) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const collection = collectionRepository.create(name);
    const summary = collectionRepository.listSummaries().find((entry) => entry.id === collection.id);
    return summary ? mapCollectionSummary(summary) : null;
  },

  updateCollection(slug: string, name: string) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const collection = collectionRepository.updateName(slug, name);
    if (!collection) {
      return null;
    }

    const summary = collectionRepository.listSummaries().find((entry) => entry.id === collection.id);
    return summary ? mapCollectionSummary(summary) : null;
  },

  deleteCollection(slug: string) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const summary = collectionRepository.listSummaries().find((entry) => entry.slug === slug);
    if (!summary) {
      return null;
    }

    const deleted = collectionRepository.delete(slug);
    if (!deleted) {
      return null;
    }

    return mapCollectionSummary(summary);
  },

  saveImage(id: number, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || !isSourceVisible(post.source_id) || post.is_deleted || post.is_trashed || isCoverPost(post.id)) {
      return null;
    }

    const collection = collectionRepository.saveToDefault(post.id);
    const summary = collectionRepository.listSummaries().find((entry) => entry.id === collection.id);

    return {
      id: post.id,
      imageId: post.id,
      isSaved: collectionRepository.isImageSaved(post.id),
      collection: summary ? mapCollectionSummary(summary) : undefined
    };
  },

  unsaveImage(id: number, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || !isSourceVisible(post.source_id) || post.is_deleted || post.is_trashed || isCoverPost(post.id)) {
      return null;
    }

    collectionRepository.unsaveEverywhere(post.id);

    return {
      id: post.id,
      imageId: post.id,
      isSaved: false
    };
  },

  addImageToCollection(slug: string, id: number, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || !isSourceVisible(post.source_id) || post.is_deleted || post.is_trashed || isCoverPost(post.id)) {
      return null;
    }

    const collection = slug === collectionConstants.defaultCollectionSlug
      ? collectionRepository.saveToDefault(post.id)
      : collectionRepository.addImage(slug, post.id);
    if (!collection) {
      return null;
    }

    const summary = collectionRepository.listSummaries().find((entry) => entry.id === collection.id);

    return {
      id: post.id,
      imageId: post.id,
      isSaved: true,
      collection: summary ? mapCollectionSummary(summary) : undefined
    };
  },

  removeImageFromCollection(slug: string, id: number, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || !isSourceVisible(post.source_id) || post.is_deleted || post.is_trashed || isCoverPost(post.id)) {
      return null;
    }

    const collection = collectionRepository.getBySlug(slug);
    if (!collection) {
      return null;
    }

    if (collection.is_default === 1) {
      collectionRepository.unsaveEverywhere(post.id);
      return {
        id: post.id,
        imageId: post.id,
        isSaved: false
      };
    }

    collectionRepository.removeImage(slug, post.id);
    const summary = collectionRepository.listSummaries().find((entry) => entry.id === collection.id);

    return {
      id: post.id,
      imageId: post.id,
      isSaved: collectionRepository.isImageSaved(post.id),
      collection: summary ? mapCollectionSummary(summary) : undefined
    };
  },

  getLikes() {
    if (!mediaIndexAvailable()) {
      return {
        items: []
      };
    }

    return {
      items: mapFeedItems(likeRepository.listLikedImages())
    };
  },

  likeImage(id: number, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || !isSourceVisible(post.source_id) || post.is_deleted || post.is_trashed || isCoverPost(post.id)) {
      return null;
    }

    likeRepository.upsert(post.id);

    return {
      id: post.id,
      liked: true
    };
  },

  unlikeImage(id: number, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!mediaIndexAvailable()) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || !isSourceVisible(post.source_id) || post.is_deleted || post.is_trashed || isCoverPost(post.id)) {
      return null;
    }

    likeRepository.remove(post.id);

    return {
      id: post.id,
      liked: false
    };
  },

  trashImage(id: number, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || !isSourceVisible(post.source_id) || post.is_deleted) {
      return null;
    }

    const folder = folderRepository.getById(post.folder_id);
    if (!folder) {
      return null;
    }

    if (post.is_trashed === 0) {
      imageRepository.moveToTrash(post.id);
      folderRepository.syncAvatarSelection(post.folder_id);
    }

    return {
      id: post.id,
      folderSlug: folder.slug
    };
  },

  restoreImage(id: number, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || !isSourceVisible(post.source_id) || post.is_deleted || post.is_trashed === 0) {
      return null;
    }

    const folder = folderRepository.getById(post.folder_id);
    if (!folder) {
      return null;
    }

    imageRepository.restoreFromTrash(post.id);
    folderRepository.syncAvatarSelection(post.folder_id);

    return {
      id: post.id,
      folderSlug: folder.slug
    };
  },

  getStatus() {
    const storageState = storageService.getState();
    const rebuildRequired = appSettingsRepository.get(LIBRARY_REBUILD_REQUIRED_SETTING_KEY) === '1';
    const defaultHomeFeedMode = getDefaultHomeFeedMode();
    const defaultLocale = getDefaultLocale();
    const defaultReelsFeedMode = getDefaultReelsFeedMode();
    const defaultFolderImageOrder = getDefaultFolderImageOrder();
    const nestedFolderTitleFormat = getNestedFolderTitleFormat();
    const treatStoriesAsFolders = getTreatStoriesAsFolders();
    const storiesMigration = getStoriesMigrationStatus();
    const treatCarouselsAsFolders = getTreatCarouselsAsFolders();
    const carouselsMigration = getCarouselsMigrationStatus();
    const allowDownloads = getAllowDownloads();
    const indexedPosts = measureOperation('status.feed_count', () => (mediaIndexAvailable() ? imageRepository.countFeed() : 0));
    const indexedMediaAssets = measureOperation('status.media_assets_count', () =>
      mediaIndexAvailable() ? imageRepository.countVisibleMediaAssets() : 0
    );
    const indexedCarousels = measureOperation('status.carousel_count', () =>
      mediaIndexAvailable() ? imageRepository.countVisibleCarousels() : 0
    );
    const indexedVideos = measureOperation('status.video_count', () =>
      mediaIndexAvailable() ? imageRepository.countVisibleSingleVideos() : 0
    );

    return {
      folders: measureOperation('status.folder_count', () => (mediaIndexAvailable() ? folderRepository.count() : 0)),
      indexedImages: indexedPosts,
      indexedPosts,
      indexedMediaAssets,
      indexedCarousels,
      indexedVideos,
      scan: this.getScanProgress(),
      storage: {
        available: mediaIndexAvailable(),
        reason: buildViewerSafeStorageReason(mediaIndexAvailable())
      },
      libraryIndex: {
        rebuildRequired,
        reason: rebuildRequired ? 'gallery_root_changed' : null,
        ignoredRootMediaCount: mediaIndexAvailable() ? countSupportedRootMediaFiles(appConfig.galleryRoot, getHeicImportSetting().enabled) : 0
      },
      preferences: {
        defaultLocale,
        defaultHomeFeedMode,
        defaultReelsFeedMode,
        defaultFolderImageOrder,
        nestedFolderTitleFormat,
        treatStoriesAsFolders,
        treatCarouselsAsFolders,
        allowDownloads
      },
      storiesMigration,
      carouselsMigration
    };
  },

  getScanProgress() {
    const lastCompletedScan = scanRunRepository.latestCompleted() ?? null;
    const scanProgress = scannerService.getProgress();

    return {
      ...scanProgress,
      currentFolder: null,
      currentFile: null,
      ...(scanProgress.operation ? { operation: { state: scanProgress.operation.state, controls: [] } } : {}),
      lastCompletedScan: toViewerSafeScanSummary(lastCompletedScan)
    };
  },

  getAdminScanProgress() {
    const lastCompletedScan = scanRunRepository.latestCompleted() ?? null;
    const scanProgress = scannerService.getProgress();

    return {
      ...scanProgress,
      recentIssues: scanRunRepository.recentIssues(),
      lastCompletedScan
    };
  },

  getStats() {
    const lastCompletedScan = scanRunRepository.latestCompleted() ?? null;
    const storageState = storageService.getState();
    const currentGalleryRoot = appConfig.galleryRoot;
    const previousGalleryRoot = appSettingsRepository.get(PREVIOUS_GALLERY_ROOT_SETTING_KEY);
    const rebuildRequired = appSettingsRepository.get(LIBRARY_REBUILD_REQUIRED_SETTING_KEY) === '1';
    const lastSuccessfulGalleryRoot = appSettingsRepository.get(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY);
    const defaultHomeFeedMode = getDefaultHomeFeedMode();
    const defaultLocale = getDefaultLocale();
    const defaultReelsFeedMode = getDefaultReelsFeedMode();
    const defaultFolderImageOrder = getDefaultFolderImageOrder();
    const nestedFolderTitleFormat = getNestedFolderTitleFormat();
    const treatStoriesAsFolders = getTreatStoriesAsFolders();
    const storiesMigration = getStoriesMigrationStatus();
    const treatCarouselsAsFolders = getTreatCarouselsAsFolders();
    const carouselsMigration = getCarouselsMigrationStatus();
    const allowDownloads = getAllowDownloads();
    const excludedFolders = getExcludedFolderSettings();

    return measureOperation('admin_stats.construction', () => {
      const indexedPosts = mediaIndexAvailable() ? imageRepository.countFeed() : 0;
      const pendingDerivativeMigrationRows = mediaIndexAvailable() ? imageRepository.countPendingDerivativeMigrationRows() : 0;

      return {
        folders: mediaIndexAvailable() ? folderRepository.count() : 0,
        indexedImages: indexedPosts,
        indexedPosts,
        indexedMediaAssets: mediaIndexAvailable() ? imageRepository.countVisibleMediaAssets() : 0,
        indexedCarousels: mediaIndexAvailable() ? imageRepository.countVisibleCarousels() : 0,
        indexedVideos: mediaIndexAvailable() ? imageRepository.countVisibleSingleVideos() : 0,
        deletedImages: mediaIndexAvailable() ? imageRepository.countDeleted() : 0,
        thumbnailCount: mediaIndexAvailable() ? imageRepository.countWithThumbnail() : 0,
        previewCount: mediaIndexAvailable() ? imageRepository.countWithPreview() : 0,
        videoDeliveryMode: appConfig.videoDeliveryMode,
        lastScan: lastCompletedScan,
        scan: this.getAdminScanProgress(),
        storage: {
          available: mediaIndexAvailable(),
          reason: storageState.reason,
          usingInMemoryDatabase: storageState.usingInMemoryDatabase
        },
        libraryIndex: {
          rebuildRequired,
          reason: rebuildRequired ? 'gallery_root_changed' : null,
          currentGalleryRoot,
          previousGalleryRoot,
          lastSuccessfulGalleryRoot,
          legacyDerivativeMigrationPending: pendingDerivativeMigrationRows > 0,
          pendingDerivativeMigrationRows,
          ignoredRootMediaCount: mediaIndexAvailable() ? countSupportedRootMediaFiles(currentGalleryRoot, getHeicImportSetting().enabled) : 0
        },
        preferences: {
          defaultLocale,
          defaultHomeFeedMode,
          defaultReelsFeedMode,
          defaultFolderImageOrder,
          nestedFolderTitleFormat,
          treatStoriesAsFolders,
          treatCarouselsAsFolders,
          allowDownloads
        },
        storiesMigration,
        carouselsMigration,
        excludedFolders,
        deletionRecovery: permanentDeletionService.getRecoveryStatus()
      };
    });
  },

  setDefaultHomeFeedMode(mode: FeedMode) {
    appSettingsRepository.set(HOME_FEED_DEFAULT_MODE_SETTING_KEY, mode);

    return {
      defaultMode: mode
    };
  },

  setDefaultLocale(defaultLocale: SupportedLocale) {
    appSettingsRepository.set(APP_DEFAULT_LOCALE_SETTING_KEY, defaultLocale);

    return {
      defaultLocale
    };
  },

  setDefaultReelsFeedMode(mode: ReelsFeedMode) {
    appSettingsRepository.set(REELS_FEED_DEFAULT_MODE_SETTING_KEY, mode);

    return {
      defaultMode: mode
    };
  },

  setDefaultFolderImageOrder(order: FolderImageOrder) {
    appSettingsRepository.set(FOLDER_IMAGE_DEFAULT_ORDER_SETTING_KEY, order);

    return {
      defaultOrder: order
    };
  },

  setNestedFolderTitleFormat(titleFormat: NestedFolderTitleFormat) {
    appSettingsRepository.set(
      NESTED_FOLDER_TITLE_FORMAT_SETTING_KEY,
      serializeNestedFolderTitleFormatSetting(titleFormat)
    );

    return {
      titleFormat
    };
  },

  setTreatStoriesAsFolders(treatStoriesAsFolders: boolean) {
    appSettingsRepository.set(TREAT_STORIES_AS_FOLDERS_SETTING_KEY, serializeTreatStoriesAsFoldersSetting(treatStoriesAsFolders));
    appSettingsRepository.set(STORIES_MIGRATION_DECISION_SETTING_KEY, treatStoriesAsFolders ? 'legacy' : 'stories');

    return {
      treatStoriesAsFolders
    };
  },

  setExcludedFolders(rules: string[]) {
    const serializedRules = serializeExcludedFolderRulesForSetting(rules);

    if (serializedRules.length > 0) {
      appSettingsRepository.set(EXCLUDED_FOLDERS_SETTING_KEY, serializedRules);
    } else {
      appSettingsRepository.remove(EXCLUDED_FOLDERS_SETTING_KEY);
    }

    return {
      ...getExcludedFolderSettings(),
      requiresScan: true
    };
  },

  getOriginalMediaFile(id: number): { path: string; filename: string } | null {
    if (isImmichSource(imageRepository.getById(id)?.source_id)) return null;
    return resolveOriginalMediaFile(id);
  },

  getOriginalImagePath(id: number): string | null {
    if (isImmichSource(imageRepository.getById(id)?.source_id)) return null;
    return resolveOriginalMediaFile(id)?.path ?? null;
  },

  async deleteImage(id: number, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || !isSourceVisible(post.source_id) || scannerService.isLibraryRebuildRequired(post.source_id)) {
      return null;
    }

    return permanentDeletionService.deletePost(post.id);
  },

  async deleteFolder(slug: string, options: DeleteFolderOptions = {}) {
    return maintenanceOperationLock.runExclusive(async () => {
      if (!storageService.getState().libraryAvailable) {
        return null;
      }

      const folder = folderRepository.getSummaryBySlug(slug);
      if (!folder) {
        return null;
      }

      if (isImmichSource(folder.source_id)) throw new Error('Immich folders are read-only. Disable or remove the source in Settings.');
      const source = getLocalSource(folder.source_id);
      if (!source?.enabled || source.config.readOnlyOriginals) throw new Error('This source does not permit original-file deletion.');
      if (scannerService.isLibraryRebuildRequired(source.id)) return null;
      await permanentDeletionService.recoverPendingDeletionsWhileLocked();
      if (permanentDeletionService.hasPendingSourceRecovery(source.id)) throw new Error('Resolve pending deletion recovery for this source first.');
      const rootPath = checkLocalSourceDirectory(source);
      const deleteSourceFolder = options.deleteSourceFolder === true;
      const normalizedFolderPath = folder.folder_path;
      const ownedFolders = folderRepository
        .getAll(source.id)
        .filter((entry) => entry.carousel_owner_folder_id === folder.id || entry.story_owner_folder_id === folder.id);
      const affectedFolderIds = [folder.id, ...ownedFolders.map((entry) => entry.id)];
      const images = affectedFolderIds.flatMap((id) => imageRepository.listForFolderDeletion(id));

      if (deleteSourceFolder) {
        if (source.managed_by !== 'environment') throw new Error('This location supports deleting indexed files individually.');
        if (appConfig.managedGalleryRelativeIgnores.some(directory => isSameOrDescendantFolderPath(normalizedFolderPath, directory))) {
          throw new Error('This directory contains Foldergram application storage.');
        }
        const affectedFolders = folderRepository
          .getAll(source.id)
          .filter((entry) => isSameOrDescendantFolderPath(normalizedFolderPath, entry.folder_path));
        const affectedImages = affectedFolders.flatMap((entry) => imageRepository.listForFolderDeletion(entry.id));
        const deletedImageCount = affectedImages.length;

        await removeDirectoryTree(resolveLocalPath(source, normalizedFolderPath, { allowMissing: true }));
        await Promise.all(
          affectedImages.flatMap((imageRecord) => {
            const thumbnailPath = resolveStoredPathWithinRoot(appConfig.thumbnailsDir, imageRecord.thumbnail_path, 'thumbnail');
            const previewPath = resolveStoredPathWithinRoot(appConfig.previewsDir, imageRecord.preview_path, 'preview');

            return [
              removeFileAndPruneAncestors(appConfig.thumbnailsDir, thumbnailPath),
              removeFileAndPruneAncestors(appConfig.previewsDir, previewPath)
            ];
          })
        );

        folderScanStateRepository.deleteTree(normalizedFolderPath, source.id);

        for (const affectedFolder of affectedFolders) {
          folderRepository.setAvatar(affectedFolder.id, null, 'auto');
          folderRepository.delete(affectedFolder.id);
        }

        return {
          slug: folder.slug,
          deletedImageCount,
          deletedFolderCount: affectedFolders.length,
          deletedSourceFolder: true
        };
      }

      await Promise.all(
        images.map(async (imageRecord) => {
          const originalPath = resolveLocalPath(source, imageRecord.relative_path, { allowMissing: true });
          const thumbnailPath = resolveStoredPathWithinRoot(appConfig.thumbnailsDir, imageRecord.thumbnail_path, 'thumbnail');
          const previewPath = resolveStoredPathWithinRoot(appConfig.previewsDir, imageRecord.preview_path, 'preview');

          if (!originalPath) {
            throw new Error('Stored image path is outside the gallery root');
          }

          await Promise.all([
            removeFileAndPruneAncestors(rootPath, originalPath),
            removeFileAndPruneAncestors(appConfig.thumbnailsDir, thumbnailPath),
            removeFileAndPruneAncestors(appConfig.previewsDir, previewPath)
          ]);
        })
      );

      for (const affectedFolder of [...ownedFolders, folder]) {
        folderScanStateRepository.delete(affectedFolder.folder_path, source.id);
        folderRepository.setAvatar(affectedFolder.id, null, 'auto');
        folderRepository.delete(affectedFolder.id);
      }

      const cleanupRelativePaths = new Set<string>([normalizedFolderPath]);
      for (const ownedFolder of ownedFolders) {
        let candidatePath = ownedFolder.folder_path;
        while (isSameOrDescendantFolderPath(normalizedFolderPath, candidatePath)) {
          cleanupRelativePaths.add(candidatePath);
          if (candidatePath === normalizedFolderPath) break;
          const parentPath = path.posix.dirname(candidatePath);
          if (parentPath === candidatePath || parentPath === '.') break;
          candidatePath = parentPath;
        }
      }

      const orderedCleanupPaths = [...cleanupRelativePaths].sort(
        (left, right) => right.split('/').length - left.split('/').length
      );
      for (const relativePath of orderedCleanupPaths) {
        await Promise.all([
          removeDirectoryIfEmpty(resolveLocalPath(source, relativePath, { allowMissing: true })),
          removeDirectoryIfEmpty(resolveWithinRoot(appConfig.thumbnailsDir, path.join(appConfig.thumbnailsDir, relativePath))),
          removeDirectoryIfEmpty(resolveWithinRoot(appConfig.previewsDir, path.join(appConfig.previewsDir, relativePath)))
        ]);
      }

      return {
        slug: folder.slug,
        deletedImageCount: images.length,
        deletedFolderCount: 1,
        deletedSourceFolder: false
      };
    });
  },

  setTreatCarouselsAsFolders(treatCarouselsAsFolders: boolean) {
    appSettingsRepository.setMany([
      {
        key: TREAT_CAROUSELS_AS_FOLDERS_SETTING_KEY,
        value: serializeTreatCarouselsAsFoldersSetting(treatCarouselsAsFolders)
      },
      {
        key: CAROUSELS_MIGRATION_DECISION_SETTING_KEY,
        value: treatCarouselsAsFolders ? 'restore' : 'carousels'
      }
    ]);

    return this.getStats();
  },

  setCarouselsMigrationDecision(decision: 'restore' | 'carousels') {
    return this.setTreatCarouselsAsFolders(decision === 'restore');
  },

  setAllowDownloads(allowDownloads: boolean) {
    appSettingsRepository.set(ALLOW_DOWNLOADS_SETTING_KEY, allowDownloads ? 'true' : 'false');
    return this.getStats();
  }
};
