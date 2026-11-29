<template>
  <section
    ref="gridElement"
    class="min-w-0"
    :class="isJustified ? 'flex flex-wrap items-start gap-[4px]' : ['grid gap-[1px]', columns === 'three' ? 'grid-cols-3' : 'grid-cols-3 md:grid-cols-4']"
  >
    <RouterLink v-for="(item, index) in items" :key="item.id" custom :to="buildImageRoute(item.id, 'sourceKind' in item && item.sourceKind === 'immich')" v-slot="{ href, navigate }">
      <a
        :href="href"
        class="group relative overflow-hidden bg-surface-alt"
        :class="isJustified ? 'shrink-0' : variant === 'reels' ? 'aspect-[9/14]' : variant === 'posts' ? 'aspect-[3/4]' : 'aspect-square'"
        :style="isJustified ? tileStyles[index] : undefined"
        @click="handleImageNavigation($event, navigate)"
        :aria-label="item.postType === 'carousel' ? t('post.carousel.open', { count: item.itemCount ?? item.mediaItems?.length ?? 0 }) : undefined"
      >
        <ResilientImage
          :src="item.thumbnailUrl"
          :alt="item.filename"
          loading="lazy"
          :retry-while="appStore.isScanning"
          class="h-full w-full group-hover:opacity-90"
          :class="isJustified ? 'object-contain' : 'object-cover group-hover:scale-[1.03]'"
          style="transition: transform 0.22s ease, opacity 0.22s ease;"
        />
        <div v-if="item.mediaType === 'video'" class="absolute inset-x-0 top-0 flex items-center justify-between px-2 py-2 text-white pointer-events-none bg-[linear-gradient(180deg,rgba(10,14,24,0.72)_0%,rgba(10,14,24,0)_100%)]">
          <span class="i-fluent-play-circle-24-filled w-[1.15rem] h-[1.15rem] text-white" aria-hidden="true" />
          <span v-if="item.durationMs" class="rounded-full bg-black/55 px-[0.42rem] py-[0.12rem] text-[0.7rem] font-semibold">
            {{ formatMediaDuration(item.durationMs) }}
          </span>
        </div>
        <div
          v-if="'postType' in item && item.postType === 'carousel'"
          class="absolute top-2 right-2 flex items-center justify-center gap-[0.22rem] rounded-[0.4rem] bg-black/45 px-[0.42rem] py-[0.2rem] text-white pointer-events-none shadow-[0_1px_4px_rgba(0,0,0,0.2)] backdrop-blur-[2px]"
          aria-hidden="true"
        >
          <span class="i-fluent-square-multiple-24-filled w-[0.9rem] h-[0.9rem] text-white" />
          <span class="text-[0.65rem] font-semibold leading-none tabular-nums">{{ item.itemCount ?? item.mediaItems?.length }}</span>
        </div>
      </a>
    </RouterLink>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { useI18n } from 'vue-i18n';

import { useJustifiedAlbumGridPreference } from '../composables/useJustifiedAlbumGridPreference';
import { useAppStore } from '../stores/app';
import type { FeedItem, SharedFeedItem } from '../types/api';
import { formatMediaDuration } from '../utils/media';
import { justifiedTiles } from '../utils/justified-grid';
import ResilientImage from './ResilientImage.vue';

const props = withDefaults(
  defineProps<{
    items: Array<FeedItem | SharedFeedItem>;
    variant?: 'square' | 'posts' | 'reels';
    columns?: 'adaptive' | 'three';
    sharedSlug?: string | null;
    albumGrid?: boolean;
  }>(),
  {
    variant: 'square',
    columns: 'adaptive',
    sharedSlug: null,
    albumGrid: false
  }
);

const appStore = useAppStore();
const route = useRoute();
const { t } = useI18n();
const { enabled: justifiedEnabled } = useJustifiedAlbumGridPreference();
const gridElement = ref<HTMLElement | null>(null);
const gridWidth = ref(0);
const isJustified = computed(() => props.albumGrid && props.variant === 'posts' && justifiedEnabled.value && gridWidth.value > 0);
const tileStyles = computed(() => {
  if (!isJustified.value) return [];
  const target = Math.max(112, Math.min(220, gridWidth.value / 3.5));
  return justifiedTiles(props.items, gridWidth.value, target, 4)
    .map(tile => ({ width: `${tile.width}px`, height: `${tile.height}px` }));
});
let observer: ResizeObserver | undefined;

function measureGrid() {
  gridWidth.value = gridElement.value?.clientWidth ?? 0;
}

onMounted(() => {
  if (!props.albumGrid) return;
  measureGrid();
  if (typeof ResizeObserver !== 'undefined' && gridElement.value) {
    observer = new ResizeObserver(measureGrid);
    observer.observe(gridElement.value);
  } else {
    window.addEventListener('resize', measureGrid);
  }
});

onBeforeUnmount(() => {
  observer?.disconnect();
  window.removeEventListener('resize', measureGrid);
});

function buildImageRoute(id: number, useAlbumRoute: boolean) {
  if (props.sharedSlug) {
    return {
      name: 'shared-post',
      params: {
        slug: props.sharedSlug,
        id: String(id)
      },
      query: route.query
    };
  }

  return {
    name: 'image',
    params: { id: String(id) },
    query: useAlbumRoute && route.name === 'folder' ? {...route.query,folder:String(route.params.slug)} : route.query
  };
}

function handleImageNavigation(event: MouseEvent, navigate: () => void) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return;
  }

  event.preventDefault();
  if (props.sharedSlug) {
    navigate();
    return;
  }

  appStore.setImageModalBackground(route.fullPath);
  navigate();
}
</script>
