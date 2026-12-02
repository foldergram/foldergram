<template>
  <section class="w-full">
    <SourceUnavailable v-if="sourcesStore.isUnavailable(foldersStore.currentFolder?.sourceId)" />
    <EmptyState
      v-else-if="appStore.isLibraryUnavailable"
      class="mx-auto w-[min(100%,56rem)]"
      :title="t('common.libraryUnavailableTitle')"
      :description="appStore.libraryUnavailableReason"
    />
    <section
      v-else-if="appStore.isRebuilding && !foldersStore.currentFolder"
      class="card mx-auto w-[min(100%,56rem)] p-8 text-center"
    >
      <p class="m-0 text-muted">
        {{ t('folder.view.rebuilding') }}
      </p>
    </section>
    <ErrorState
      v-else-if="foldersStore.folderError"
      class="mx-auto w-[min(100%,56rem)]"
      :title="t('folder.view.loadErrorTitle')"
      :message="foldersStore.folderError"
    />
    <template v-else-if="foldersStore.currentFolder">
      <div class="mx-auto grid w-full max-w-[69rem] gap-[0.15rem]">
        <div class="mx-auto w-[min(100%,54rem)]">
          <FolderHeader
            :folder="foldersStore.currentFolder"
            :has-avatar-story="folderStoriesStore.hasAvatarStory"
            @open-avatar-story="openAvatarStory"
          />
        </div>
        <div
          v-if="folderStoriesStore.listError"
          class="mx-auto mb-5 grid w-[min(100%,66.5625rem)] gap-[0.75rem] rounded-[1rem] border border-[rgba(214,48,49,0.24)] bg-[rgba(214,48,49,0.08)] px-4 py-[0.95rem] text-[#c0392b]"
          role="alert"
        >
          <p class="m-0 text-[0.92rem]">{{ folderStoriesStore.listError }}</p>
          <div>
            <button
              class="inline-flex min-h-9 items-center justify-center rounded-[0.8rem] border border-[rgba(192,57,43,0.18)] bg-white/65 px-3 text-[0.82rem] font-semibold text-[#a93226] transition-colors duration-180 hover:bg-white"
              type="button"
              @click="retryFolderStories"
            >
              {{ t('folder.view.retryStories') }}
            </button>
          </div>
        </div>
        <section class="mx-auto min-w-0 w-[min(100%,66.5625rem)]">
            <div
              v-if="folderStoriesStore.highlights.length"
              class="story-rail-shell mb-5"
              :aria-label="t('folder.header.openStories')"
            >
              <div class="story-rail pb-3 pt-[0.12rem]">
                <div class="story-rail__track mx-auto justify-center">
                  <button
                    v-for="story in folderStoriesStore.highlights"
                    :key="story.id"
                    class="story-rail__item story-rail__button"
                    :title="`${story.title} · ${story.subtitle}`"
                    type="button"
                    @click="openStoryViewer(story.id)"
                  >
                    <div
                      class="story-rail__ring"
                      style="background: var(--story-ring);"
                    >
                      <div class="story-rail__ring-inner">
                        <Avatar class="story-rail__avatar" :name="story.title" :src="story.coverImage.thumbnailUrl" />
                      </div>
                    </div>
                    <span class="story-rail__label">{{ story.title }}</span>
                  </button>
                </div>
              </div>
            </div>
            <div class="flex justify-center border-b border-border" :aria-label="t('folder.tabs.sections')">
              <div class="flex items-center gap-40 pt-[0.2rem] max-sm:gap-[2.9rem] max-sm:pt-[0.12rem]">
                <button
                  class="relative inline-flex h-[2.2rem] w-[3.15rem] cursor-pointer items-center justify-center border-0 bg-transparent p-0 text-muted transition-colors duration-[180ms] hover:text-text"
                  :class="activeTab === 'posts' ? 'text-text' : ''"
                  type="button"
                  :aria-label="t('folder.tabs.posts')"
                  :title="t('folder.tabs.posts')"
                  :aria-pressed="activeTab === 'posts'"
                  @click="setTab('posts')"
                >
                  <svg
                    class="w-7 h-7 mb-3"
                    viewBox="0 0 24 24"
                    fill="currentColor"
                    aria-hidden="true"
                  >
                    <rect x="3" y="3" width="4" height="4" rx="0.75" />
                    <rect x="10" y="3" width="4" height="4" rx="0.75" />
                    <rect x="17" y="3" width="4" height="4" rx="0.75" />
                    <rect x="3" y="10" width="4" height="4" rx="0.75" />
                    <rect x="10" y="10" width="4" height="4" rx="0.75" />
                    <rect x="17" y="10" width="4" height="4" rx="0.75" />
                    <rect x="3" y="17" width="4" height="4" rx="0.75" />
                    <rect x="10" y="17" width="4" height="4" rx="0.75" />
                    <rect x="17" y="17" width="4" height="4" rx="0.75" />
                  </svg>
                  <span
                    v-if="activeTab === 'posts'"
                    class="absolute bottom-[0.02rem] left-[0.15rem] right-[0.15rem] h-[2px] rounded-full bg-current"
                    aria-hidden="true"
                  ></span>
                </button>
                <button
                  v-if="hasReelsTab"
                  class="relative inline-flex h-[2.2rem] w-[3.15rem] cursor-pointer items-center justify-center border-0 bg-transparent p-0 text-muted transition-colors duration-[180ms] hover:text-text"
                  :class="activeTab === 'reels' ? 'text-text' : ''"
                  type="button"
                  :aria-label="t('folder.tabs.reels')"
                  :title="t('folder.tabs.reels')"
                  :aria-pressed="activeTab === 'reels'"
                  @click="setTab('reels')"
                >
                  <span
                    class="i-fluent-play-circle-24-filled w-7 h-7 mb-3"
                    aria-hidden="true"
                  />
                  <span
                    v-if="activeTab === 'reels'"
                    class="absolute bottom-[0.02rem] left-[0.15rem] right-[0.15rem] h-[2px] rounded-full bg-current"
                    aria-hidden="true"
                  ></span>
                </button>
                <button
                  v-if="hasLikesTab"
                  class="relative inline-flex h-[2.2rem] w-[3.15rem] cursor-pointer items-center justify-center border-0 bg-transparent p-0 text-muted transition-colors duration-[180ms] hover:text-text"
                  :class="activeTab === 'likes' ? 'text-text' : ''"
                  type="button"
                  :aria-label="likesStore.collectionLabel"
                  :title="likesStore.collectionLabel"
                  :aria-pressed="activeTab === 'likes'"
                  @click="setTab('likes')"
                >
                  <span class="i-fluent-heart-20-filled w-7 h-7 mb-3" aria-hidden="true" />
                  <span
                    v-if="activeTab === 'likes'"
                    class="absolute bottom-[0.02rem] left-[0.15rem] right-[0.15rem] h-[2px] rounded-full bg-current"
                    aria-hidden="true"
                  ></span>
                </button>
              </div>
            </div>
            <div v-if="activeTab === 'likes' && likesStore.loading" class="card mt-5 p-8 text-center">
              <p class="text-muted">{{ likesStore.loadingLabel }}</p>
            </div>
            <EmptyState
              v-else-if="displayedItems.length === 0"
              class="mt-5"
              :title="activeTab === 'reels'
                ? t('folder.view.emptyReelsTitle')
                : activeTab === 'likes'
                  ? likesStore.emptyTitle
                  : t('folder.view.emptyPostsTitle')"
              :description="activeTab === 'reels'
                ? t('folder.view.emptyReelsDescription')
                : activeTab === 'likes'
                  ? likesStore.emptyDescription
                  : t('folder.view.emptyPostsDescription')"
            />
            <FolderGrid
              v-else
              :items="displayedItems"
              album-grid
              :variant="activeTab === 'reels' ? 'reels' : 'posts'"
            />
            <div class="pt-6">
              <InfiniteLoader
                v-if="activeTab !== 'likes'"
                :loading="foldersStore.loadingFolder"
                :has-more="foldersStore.currentHasMore"
                @load-more="loadMore"
              />
            </div>
          </section>
      </div>

      <StoriesModal
        v-if="activeStoryViewerId && folderStoriesStore.items.length"
        :items="folderStoriesStore.items"
        :initial-id="activeStoryViewerId"
        :rail-singular-label="t('moments.rails.highlights.singularLabel')"
        :store="folderStoriesStore"
        @close="closeStoryViewer"
      />
    </template>
    <EmptyState
      v-else-if="hasLoadedOnce && !foldersStore.loadingFolder"
      class="mx-auto w-[min(100%,56rem)]"
      :title="t('folder.view.noDirectPostsTitle')"
      :description="t('folder.view.noDirectPostsDescription')"
    />
  </section>
</template>

<script setup lang="ts">
  import { computed, onMounted, ref, watch } from "vue"
  import SourceUnavailable from '../components/SourceUnavailable.vue';
  import { useSourcesStore } from '../stores/sources';
  import { useI18n } from "vue-i18n"
  import { useRoute, useRouter } from "vue-router"

  import EmptyState from "../components/EmptyState.vue"
  import ErrorState from "../components/ErrorState.vue"
  import InfiniteLoader from "../components/InfiniteLoader.vue"
  import FolderGrid from "../components/FolderGrid.vue"
  import FolderHeader from "../components/FolderHeader.vue"
  import Avatar from "../components/Avatar.vue"
  import StoriesModal from "../components/StoriesModal.vue"
  import { useAppStore } from "../stores/app"
  import { useAuthStore } from "../stores/auth"
  import { useFolderStoriesStore } from "../stores/folder-stories"
  import { useFoldersStore } from "../stores/folders"
  import { useLikesStore } from "../stores/likes"

  const props = defineProps<{
    slug: string
  }>()

  const appStore = useAppStore()
  const sourcesStore = useSourcesStore();
  const authStore = useAuthStore()
  const likesStore = useLikesStore()
  const folderStoriesStore = useFolderStoriesStore()
  const foldersStore = useFoldersStore()
  const route = useRoute()
  const router = useRouter()
  const { t } = useI18n()
  const hasLoadedOnce = ref(false)
  const activeStoryViewerId = ref<string | null>(null)
  const activeTab = computed<"posts" | "reels" | "likes">(() =>
    route.query.tab === "reels"
      ? "reels"
      : route.query.tab === "likes"
        ? "likes"
        : "posts",
  )
  const likedItems = computed(() => likesStore.itemsForFolder(props.slug))
  const displayedItems = computed(() =>
    activeTab.value === "likes" ? likedItems.value : foldersStore.currentImages,
  )
  const hasLikesTab = computed(
    () => authStore.canUseSavedItems && likedItems.value.length > 0,
  )
  const hasReelsTab = computed(
    () => (foldersStore.currentFolder?.videoCount ?? 0) > 0,
  )

  async function loadFolder() {
    if (appStore.isLibraryUnavailable) {
      hasLoadedOnce.value = true
      return
    }

    await Promise.all([
      foldersStore.loadFolder(
        props.slug,
        true,
        activeTab.value === "reels" ? "video" : undefined,
      ),
      folderStoriesStore.fetchStories(props.slug, folderStoriesStore.currentFolderSlug !== props.slug),
    ])

    if (activeTab.value === "reels" && !hasReelsTab.value) {
      await router.replace({
        name: "folder",
        params: { slug: props.slug },
        query: Object.fromEntries(
          Object.entries(route.query).filter(([key]) => key !== "tab"),
        ),
      })
      return
    }

    hasLoadedOnce.value = true
  }

  async function loadMore() {
    if (foldersStore.currentHasMore) {
      await foldersStore.loadFolder(
        props.slug,
        false,
        activeTab.value === "reels" ? "video" : undefined,
      )
    }
  }

  async function setTab(tab: "posts" | "reels" | "likes") {
    if (activeTab.value === tab) {
      return
    }

    const nextQuery =
      tab === "posts"
        ? Object.fromEntries(
            Object.entries(route.query).filter(([key]) => key !== "tab"),
          )
        : Object.fromEntries(
            Object.entries({ ...route.query, tab }),
          )

    await router.replace({
      name: "folder",
      params: { slug: props.slug },
      query: nextQuery,
    })
  }

  function openAvatarStory() {
    if (!folderStoriesStore.hasAvatarStory || !folderStoriesStore.avatarStoryId) {
      return
    }

    activeStoryViewerId.value = folderStoriesStore.avatarStoryId
  }

  function openStoryViewer(id: string) {
    activeStoryViewerId.value = id
  }

  function closeStoryViewer() {
    activeStoryViewerId.value = null
  }

  async function retryFolderStories() {
    await folderStoriesStore.fetchStories(props.slug, true)
  }

  const likesReady = computed(
    () => !authStore.canUseSavedItems || (likesStore.initialized && !likesStore.loading),
  )

  async function redirectInvalidLikesTab() {
    if (
      route.name !== "folder" ||
      activeTab.value !== "likes" ||
      !likesReady.value ||
      hasLikesTab.value
    ) {
      return
    }

    await router.replace({
      name: "folder",
      params: { slug: props.slug },
      query: Object.fromEntries(
        Object.entries(route.query).filter(([key]) => key !== "tab"),
      ),
    })
  }

  onMounted(async () => {
    void likesStore.initialize()
    await loadFolder()
    await redirectInvalidLikesTab()
  })
  watch([() => route.name, likesReady, hasLikesTab, activeTab], redirectInvalidLikesTab)
  watch(
    () => [props.slug, activeTab.value] as const,
    async () => {
      hasLoadedOnce.value = false
      activeStoryViewerId.value = null
      await loadFolder()
    },
  )
</script>
