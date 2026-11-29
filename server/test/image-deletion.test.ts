import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createFingerprint,
  getMediaTypeFromExtension,
  getMimeTypeFromExtension,
  getPreviewRelativePath,
  getThumbnailRelativePath
} from '../src/utils/image-utils.js';

type AppConfigModule = typeof import('../src/config/env.js');
type RepositoriesModule = typeof import('../src/db/repositories.js');
type ModelsModule = typeof import('../src/types/models.js');

type ImageRecord = ModelsModule['ImageRecord'];

describe.sequential('image deletion', () => {
  let tempRoot = '';
  let appConfig: AppConfigModule['appConfig'];
  let folderRepository: RepositoriesModule['folderRepository'];
  let imageRepository: RepositoriesModule['imageRepository'];
  let maintenanceRepository: RepositoriesModule['maintenanceRepository'];

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'insta-image-deletion-'));

    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('DATA_ROOT', path.join(tempRoot, 'data'));
    vi.stubEnv('GALLERY_ROOT', path.join(tempRoot, 'gallery'));
    vi.stubEnv('DB_DIR', path.join(tempRoot, 'db'));
    vi.stubEnv('THUMBNAILS_DIR', path.join(tempRoot, 'thumbnails'));
    vi.stubEnv('PREVIEWS_DIR', path.join(tempRoot, 'previews'));

    vi.resetModules();

    ({ appConfig } = await import('../src/config/env.js'));
    ({ folderRepository, imageRepository, maintenanceRepository } = await import('../src/db/repositories.js'));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  beforeEach(async () => {
    maintenanceRepository.resetLibraryIndex();
    await Promise.all([
      fs.rm(appConfig.galleryRoot, { recursive: true, force: true }),
      fs.rm(appConfig.thumbnailsDir, { recursive: true, force: true }),
      fs.rm(appConfig.previewsDir, { recursive: true, force: true })
    ]);
    await Promise.all([
      fs.mkdir(appConfig.galleryRoot, { recursive: true }),
      fs.mkdir(appConfig.thumbnailsDir, { recursive: true }),
      fs.mkdir(appConfig.previewsDir, { recursive: true })
    ]);
  });

  it('deletes an image that a folder uses as its avatar and gives the folder another one', async () => {
    const { folder, images } = await createIndexedFolder('trips', ['photo-1.jpg', 'photo-2.jpg']);
    const [cover, other] = images;
    folderRepository.setAvatar(folder.id, cover.id, 'manual');
    expect(folderRepository.getById(folder.id)?.avatar_image_id).toBe(cover.id);

    expect(() => imageRepository.deleteById(cover.id)).not.toThrow();

    expect(imageRepository.getById(cover.id)).toBeUndefined();
    const updatedFolder = folderRepository.getById(folder.id);
    expect(updatedFolder?.avatar_image_id).toBe(other.id);
    expect(updatedFolder?.avatar_source).toBe('auto');
  });

  it('leaves the avatar empty when the deleted image was the only one in the folder', async () => {
    const { folder, images } = await createIndexedFolder('solo', ['photo-1.jpg']);
    folderRepository.setAvatar(folder.id, images[0].id, 'manual');

    expect(() => imageRepository.deleteById(images[0].id)).not.toThrow();

    expect(imageRepository.getById(images[0].id)).toBeUndefined();
    const updatedFolder = folderRepository.getById(folder.id);
    expect(updatedFolder?.avatar_image_id).toBeNull();
  });

  async function createIndexedFolder(
    relativeFolderPath: string,
    filenames: string[]
  ): Promise<{ folder: ReturnType<typeof folderRepository.upsert>; images: ImageRecord[] }> {
    const folder = folderRepository.upsert({
      slug: relativeFolderPath.replaceAll('/', '-'),
      name: path.posix.basename(relativeFolderPath),
      folderPath: relativeFolderPath,
      role: 'normal'
    });
    const images: ImageRecord[] = [];

    for (const [index, filename] of filenames.entries()) {
      const relativePath = `${relativeFolderPath}/${filename}`;
      const absolutePath = path.join(appConfig.galleryRoot, relativePath);
      const extension = path.extname(filename).toLowerCase();
      const mediaType = getMediaTypeFromExtension(extension);
      const thumbnailRelativePath = getThumbnailRelativePath(relativePath);
      const previewRelativePath = getPreviewRelativePath(relativePath, mediaType);

      await fs.mkdir(path.dirname(absolutePath), { recursive: true });
      await fs.writeFile(absolutePath, `source:${relativePath}`);

      const fileSize = Buffer.byteLength(`source:${relativePath}`);
      const mtimeMs = 1_700_000_000_000 + index;
      const image = imageRepository.upsert({
        folderId: folder.id,
        filename,
        extension,
        relativePath,
        absolutePath,
        fileSize,
        width: 1200,
        height: 800,
        mediaType,
        mimeType: getMimeTypeFromExtension(extension),
        durationMs: mediaType === 'video' ? 15_000 : null,
        fingerprint: createFingerprint(relativePath, fileSize, mtimeMs),
        mtimeMs,
        firstSeenAt: '2026-03-01T00:00:00.000Z',
        sortTimestamp: mtimeMs,
        takenAt: mtimeMs,
        takenAtSource: 'mtime',
        exifJson: mediaType === 'image' ? '{}' : null,
        thumbnailPath: thumbnailRelativePath,
        previewPath: previewRelativePath
      });

      images.push(image);
    }

    return { folder, images };
  }
});
