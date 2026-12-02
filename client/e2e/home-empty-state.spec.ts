import { expect, test } from '@playwright/test';

const stats = {
  folders: 0, indexedImages: 0, indexedVideos: 0,
  scan: { isScanning: false, lastCompletedScan: null },
  storage: { available: true, reason: null },
  libraryIndex: { rebuildRequired: false, reason: null, ignoredRootMediaCount: 0 },
  preferences: { defaultLocale: 'en', defaultHomeFeedMode: 'recent', defaultReelsFeedMode: 'random' },
  storiesMigration: { hasLegacyStoriesCandidates: false, decisionPending: false },
  carouselsMigration: { hasLegacyCarouselsCandidates: false, decisionPending: false, reconciliationPending: false }
};
const primary = {
  id: 1, kind: 'local', name: 'Primary gallery', managed_by: 'environment',
  rootPath: '/app/data/gallery', enabled: 1, available: true, status: 'ready',
  asset_count: 0, folder_count: 0, progress: 100, syncing: false
};

for (const locale of ['en', 'de', 'es', 'zh'] as const) {
  for (const theme of ['light', 'dark'] as const) {
    for (const width of [320, 360, 390, 1280]) {
      test(`empty Home is usable at ${width}px in ${locale} / ${theme}`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: 850 });
        await page.addInitScript(({ locale, theme }) => {
          localStorage.setItem('foldergram-locale', locale);
          localStorage.setItem('foldergram-theme', theme);
        }, { locale, theme });
        await page.route('https://fonts.googleapis.com/**', route => route.abort());
        await page.route('https://fonts.gstatic.com/**', route => route.abort());
        await page.route('**/api/**', route => {
          const pathname = new URL(route.request().url()).pathname;
          const responses: Record<string, unknown> = {
            '/api/auth/status': {
              enabled: false, authenticated: true, role: 'admin', accessMode: 'off',
              likesMode: 'shared', defaultLocale: locale,
              capabilities: {
                canManageLibrary: true, canDeleteMedia: true, canAccessSettings: true,
                canUseSharedLikes: true, canUseSharedCollections: true
              }
            },
            '/api/status': stats,
            '/api/admin/stats': { ...stats, excludedFolders: { envExcludedFolders: [], customExcludedFolders: [], effectiveExcludedFolders: [] } },
            '/api/admin/sources': { items: [primary] },
            '/api/sources/status': { items: [primary], hasLocalPosts: false, hasVisiblePosts: false },
            '/api/feed': { items: [], page: 1, limit: 20, total: 0, hasMore: false, mode: 'recent' }
          };
          return route.fulfill({ json: responses[pathname] ?? { items: [] } });
        });
        await page.goto('/');
        const connect = page.locator('a[href="/settings#sources"]');
        await expect(connect).toBeVisible();
        await expect(connect).toHaveAttribute('href', '/settings#sources');
        const scan = page.getByRole('button', { name: /scan|scannen|escanear|扫描/i }).first();
        await expect(scan).toBeVisible();
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(overflow, 'Home must not overflow horizontally').toBeLessThanOrEqual(1);
        if (width === 320 || width === 1280) {
          await page.screenshot({ path: testInfo.outputPath(`home-empty-${locale}-${theme}-${width}.png`), fullPage: true });
        }
      });
    }
  }
}
