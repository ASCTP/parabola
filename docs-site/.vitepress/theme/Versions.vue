<script setup lang="ts">
import { useData } from "vitepress";
import { computed, onMounted, ref } from "vue";
import { isManifest, isOutdated, pathOf, type VersionsManifest } from "./versions";

// The manifest is fetched at runtime, so an old snapshot learns about newer releases
// without being rebuilt.
defineProps<{ banner?: boolean }>();
const { theme } = useData();
const config = computed(() => theme.value.versions as { current?: string; manifest: string });
const manifest = ref<VersionsManifest>();

onMounted(async () => {
  if (config.value.current === undefined) return;
  try {
    const response = await fetch(config.value.manifest);
    const body: unknown = response.ok ? await response.json() : undefined;
    if (isManifest(body)) manifest.value = body;
  } catch {
    // Without a manifest the page still works. It only loses the selector.
  }
});

function select(event: Event) {
  const path = manifest.value && pathOf(manifest.value, (event.target as HTMLSelectElement).value);
  if (path) window.location.href = path;
}
</script>

<template>
  <div v-if="banner && isOutdated(config.current, manifest)" class="parabola-version-banner">
    This is the documentation for v{{ config.current }}. The latest release is
    <a :href="pathOf(manifest!, manifest!.latest)">v{{ manifest!.latest }}</a>.
  </div>
  <select
    v-else-if="!banner && manifest"
    class="parabola-version-select"
    aria-label="Documentation version"
    :value="config.current"
    @change="select"
  >
    <option v-for="entry in manifest.versions" :key="entry.version" :value="entry.version">
      v{{ entry.version }}{{ entry.version === manifest.latest ? " (latest)" : "" }}
    </option>
  </select>
</template>
