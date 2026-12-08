import {
  canReportPlaybackToSlot, createConnectionSlot, isPersonalMediaSlot, mergeCatalogEntries, resolveCardPresentation,
  resolveDetailTarget, resolveStreamDeliveryRoute, sortByLatestRelease,
  type CatalogCandidate, type ConnectionSlot, type StreamRouteContext,
} from '@mediamanager/host-core';
import {
  createMemoryBackend, createScopedStorage, type KeyValueBackend, type ProviderIds,
  type SourceCatalogPage, type SourceDomainCapability, type SourceEpisodeEntry, type SourceNextUpPage,
  type SourcePlugin, type SourcePluginFieldValues, type SourcePreparedStream, type SourcePrepareOptions,
  type SourceSeriesDetail, type SourceSession, type SourceVideoDetail, type UiSchemaDocument,
} from '@mediamanager/plugin-sdk';

export interface RegisteredSourcePluginInfo {
  id: string;
  name: string;
  version: string;
  defaultEnabled: boolean;
  enabled: boolean;
  playable: boolean;
  capabilities: readonly SourceDomainCapability[];
  uiSchema?: UiSchemaDocument;
}

export interface ConnectSlotRequest {
  pluginId: string;
  values: SourcePluginFieldValues;
  deviceId: string;
  serverName?: string;
}

export type LibraryPage = SourceCatalogPage;
export type LibrarySeriesPage = SourceCatalogPage;
export type LibrarySeries = SourceSeriesDetail & { slotId?: string };
export type LibraryEpisode = SourceEpisodeEntry;
export type LibraryNextUpPage = SourceNextUpPage;
export type LibraryMovie = SourceVideoDetail & { slotId?: string };
export type LibraryStream = SourcePreparedStream & { slotId?: string };

export interface MergedSourceRef {
  slotId: string;
  pluginId: string;
  serverName: string;
  itemId: string;
  playable: boolean;
}

export interface MergedCatalogEntry {
  key: string;
  domain: 'movie' | 'series';
  title: string;
  year?: number;
  premiereDate?: string;
  latestEpisodeAiredAt?: string;
  overview: string;
  posterUrl?: string;
  providerIds: ProviderIds;
  cardSlotId: string;
  cardServerName: string;
  targetSlotId: string;
  targetItemId: string;
  playable: boolean;
  metadataOnlyFallback: boolean;
  playableSources: MergedSourceRef[];
  allSources: MergedSourceRef[];
}

export interface MergedBrowseResult {
  entries: MergedCatalogEntry[];
  totalCountKnown: boolean;
  warnings: string[];
  nextOffset: number | null;
}

interface SlotRuntime {
  slot: ConnectionSlot;
  session: SourceSession;
}

export function createLibraryHub(
  plugins: readonly SourcePlugin[],
  version: string,
  options: { storageBackend?: KeyValueBackend; locale?: string } = {},
) {
  const storageBackend = options.storageBackend ?? createMemoryBackend();
  let locale = options.locale ?? 'en-US';
  const pluginMap = new Map<string, SourcePlugin>();
  const pluginOrder: string[] = [];
  const enabledPlugins = new Set<string>();

  for (const plugin of plugins) {
    pluginMap.set(plugin.manifest.id, plugin);
    pluginOrder.push(plugin.manifest.id);
    if (plugin.manifest.defaultEnabled !== false) {
      enabledPlugins.add(plugin.manifest.id);
    }
  }

  const runtimes = new Map<string, SlotRuntime>();
  const priorityOrder: string[] = [];
  const playbackSessions = new Map<string, string>();
  let activeSlotId: string | undefined;
  let serial = 0;

  function pluginInfos(): RegisteredSourcePluginInfo[] {
    return pluginOrder.map(id => {
      const plugin = pluginMap.get(id)!;
      const caps = plugin.manifest.sourceCapabilities ?? [];
      return {
        id: plugin.manifest.id,
        name: plugin.manifest.name,
        version: plugin.manifest.version,
        defaultEnabled: plugin.manifest.defaultEnabled !== false,
        enabled: enabledPlugins.has(id),
        playable: caps.includes('playback'),
        capabilities: caps,
        uiSchema: plugin.manifest.uiSchema,
      };
    });
  }

  function orderedSlots(): ConnectionSlot[] {
    return priorityOrder.map(id => runtimes.get(id)?.slot).filter((slot): slot is ConnectionSlot => Boolean(slot));
  }

  function requirePlayable(slotId?: string): SlotRuntime {
    const id = slotId ?? activeSlotId ?? priorityOrder.find(candidate => runtimes.get(candidate)?.slot.playable);
    const runtime = id ? runtimes.get(id) : undefined;
    if (!runtime || !runtime.slot.playable) throw new Error('unauthorized');
    return runtime;
  }

  async function disconnectSlotInternal(slotId: string) {
    const runtime = runtimes.get(slotId);
    if (!runtime) return;
    runtimes.delete(slotId);
    const index = priorityOrder.indexOf(slotId);
    if (index >= 0) priorityOrder.splice(index, 1);
    for (const [sessionId, ownerId] of playbackSessions.entries()) {
      if (ownerId === slotId) playbackSessions.delete(sessionId);
    }
    if (activeSlotId === slotId) {
      activeSlotId = priorityOrder.find(id => runtimes.get(id)?.slot.playable) ?? priorityOrder[0];
    }
    await runtime.session.signOut();
  }

  return {
    async setLocale(nextLocale: string): Promise<void> {
      if (typeof nextLocale === 'string' && nextLocale.trim()) locale = nextLocale.trim();
    },

    resolveDeliveryRoute(context: StreamRouteContext) {
      return resolveStreamDeliveryRoute(context);
    },

    async listPlugins(): Promise<RegisteredSourcePluginInfo[]> {
      return pluginInfos();
    },

    async setPluginEnabled(pluginId: string, enabled: boolean): Promise<RegisteredSourcePluginInfo[]> {
      if (!pluginMap.has(pluginId)) throw new Error('response');
      if (enabled) {
        enabledPlugins.add(pluginId);
      } else {
        enabledPlugins.delete(pluginId);
        // Disconnect any active slots belonging to a disabled plugin so it stops participating immediately.
        const toDisconnect = priorityOrder.filter(id => runtimes.get(id)?.slot.pluginId === pluginId);
        if (toDisconnect.length) {
          await Promise.allSettled(toDisconnect.map(id => disconnectSlotInternal(id)));
        }
      }
      return pluginInfos();
    },

    async connectSlot(input: ConnectSlotRequest): Promise<ConnectionSlot> {
      const plugin = pluginMap.get(input.pluginId);
      if (!plugin) throw new Error('response');
      if (!enabledPlugins.has(input.pluginId)) throw new Error('forbidden');
      const slotId = `${input.pluginId}-${++serial}`;
      const storage = createScopedStorage(storageBackend, plugin.manifest.id, slotId);
      const session = await plugin.connect(input.values, {
        deviceId: input.deviceId,
        appVersion: version,
        locale,
        storage,
      });
      const slot = createConnectionSlot({
        slotId,
        pluginId: plugin.manifest.id,
        serverId: session.serverId,
        serverName: input.serverName?.trim() || session.serverName || plugin.manifest.name,
        address: session.address,
        userId: session.userId,
        username: session.username,
        deviceId: input.deviceId,
        capabilities: plugin.manifest.sourceCapabilities ?? [],
        playable: session.playable,
        accountKind: session.accountKind,
        isApiKeyAdmin: session.isApiKeyAdmin,
      });
      runtimes.set(slotId, { slot, session });
      priorityOrder.push(slotId);
      if (!activeSlotId || !runtimes.get(activeSlotId)?.slot.playable) activeSlotId = slotId;
      return slot;
    },

    async listSlots(): Promise<{ slots: ConnectionSlot[]; activeSlotId?: string }> {
      return { slots: orderedSlots(), activeSlotId };
    },

    async selectSlot(slotId: string): Promise<{ slots: ConnectionSlot[]; activeSlotId?: string }> {
      if (!runtimes.has(slotId)) throw new Error('unauthorized');
      activeSlotId = slotId;
      return { slots: orderedSlots(), activeSlotId };
    },

    async moveSlot(slotId: string, delta: -1 | 1): Promise<{ slots: ConnectionSlot[]; activeSlotId?: string }> {
      const index = priorityOrder.indexOf(slotId);
      const next = index + delta;
      if (index >= 0 && next >= 0 && next < priorityOrder.length) {
        const current = priorityOrder[index]!;
        priorityOrder[index] = priorityOrder[next]!;
        priorityOrder[next] = current;
      }
      return { slots: orderedSlots(), activeSlotId };
    },

    async removeSlot(slotId: string): Promise<{ slots: ConnectionSlot[]; activeSlotId?: string }> {
      await Promise.allSettled([disconnectSlotInternal(slotId)]);
      return { slots: orderedSlots(), activeSlotId };
    },

    async signOut(): Promise<void> {
      const ids = [...priorityOrder];
      activeSlotId = undefined;
      playbackSessions.clear();
      // H-39: sign out EVERY slot even when an earlier slot is offline or throws.
      await Promise.allSettled(ids.map(id => disconnectSlotInternal(id)));
    },

    async browse(search: string, offset: number, resumeOnly = false, slotId?: string): Promise<LibraryPage> {
      const runtime = requirePlayable(slotId);
      if (resumeOnly && !isPersonalMediaSlot(runtime.slot)) throw new Error('forbidden');
      if (!runtime.session.browseMovies) throw new Error('unsupported');
      return runtime.session.browseMovies(search, offset, resumeOnly);
    },

    async browseSeries(search: string, offset: number, slotId?: string): Promise<LibrarySeriesPage> {
      const runtime = requirePlayable(slotId);
      if (!runtime.session.browseSeries) throw new Error('unsupported');
      return runtime.session.browseSeries(search, offset);
    },

    async seriesSeasons(seriesId: string, slotId?: string): Promise<LibrarySeries> {
      const runtime = requirePlayable(slotId);
      if (!runtime.session.seriesSeasons) throw new Error('unsupported');
      const show = await runtime.session.seriesSeasons(seriesId);
      return { ...show, slotId: runtime.slot.slotId };
    },

    async seasonEpisodes(seriesId: string, seasonId?: string, slotId?: string): Promise<readonly LibraryEpisode[]> {
      const runtime = requirePlayable(slotId);
      if (!runtime.session.seasonEpisodes) throw new Error('unsupported');
      return runtime.session.seasonEpisodes(seriesId, seasonId);
    },

    async nextUp(offset: number, slotId?: string): Promise<LibraryNextUpPage> {
      const runtime = requirePlayable(slotId);
      if (!isPersonalMediaSlot(runtime.slot)) throw new Error('forbidden');
      if (!runtime.session.nextUp) throw new Error('unsupported');
      return runtime.session.nextUp(offset);
    },

    async details(id: string, selectedVersionId?: string, slotId?: string): Promise<LibraryMovie> {
      const runtime = requirePlayable(slotId);
      if (!runtime.session.details) throw new Error('unsupported');
      const detail = await runtime.session.details(id, selectedVersionId);
      return { ...detail, slotId: runtime.slot.slotId };
    },

    async prepare(
      itemId: string,
      position: number,
      supported: readonly string[],
      useDecoder = false,
      options?: SourcePrepareOptions & { slotId?: string },
    ): Promise<LibraryStream> {
      const runtime = requirePlayable(options?.slotId);
      if (!runtime.session.prepare) throw new Error('unsupported');
      const stream = await runtime.session.prepare(itemId, position, supported, useDecoder, options);
      playbackSessions.set(stream.id, runtime.slot.slotId);
      return { ...stream, slotId: runtime.slot.slotId };
    },

    async update(
      id: string,
      event: 'start' | 'progress' | 'stop',
      position: number,
      paused: boolean,
      tracks?: { audio?: number; subtitle?: number },
    ): Promise<void> {
      const ownerSlotId = playbackSessions.get(id);
      if (!ownerSlotId) return;
      const runtime = runtimes.get(ownerSlotId);
      if (!runtime || !runtime.slot.playable || !runtime.session.update) return;
      // Enforce single-stream reporting boundary: report ONLY to the active stream's owning slot.
      if (!canReportPlaybackToSlot(ownerSlotId, runtime.slot)) return;
      await runtime.session.update(id, event, position, paused, tracks);
      if (event === 'stop') playbackSessions.delete(id);
    },

    async browseMerged(
      domain: 'movie' | 'series',
      search = '',
      browseOptions: { excludeUnreleased?: boolean; nowMs?: number; offset?: number } = {},
    ): Promise<MergedBrowseResult> {
      const activeRuntimes = priorityOrder
        .map(id => runtimes.get(id))
        .filter((runtime): runtime is SlotRuntime => Boolean(runtime && runtime.slot.enabled));
      if (!activeRuntimes.length) throw new Error('unauthorized');

      const offset = typeof browseOptions.offset === 'number' && Number.isFinite(browseOptions.offset) && browseOptions.offset >= 0
        ? Math.floor(browseOptions.offset) : 0;
      const candidates: CatalogCandidate[] = [];
      const warnings: string[] = [];
      let nextOffset: number | null = null;

      const settled = await Promise.allSettled(activeRuntimes.map(async runtime => {
        const loader = domain === 'movie' ? runtime.session.browseMovies : runtime.session.browseSeries;
        if (!loader) return { entries: [] as CatalogCandidate[], next: null as number | null };
        const page = await loader(search, offset, false);
        return {
          next: page.next,
          entries: page.entries.map((entry): CatalogCandidate => ({
            slotId: runtime.slot.slotId,
            itemId: entry.id,
            domain,
            playable: runtime.slot.playable,
            title: entry.title,
            year: entry.year,
            premiereDate: entry.premiereDate,
            latestEpisodeAiredAt: entry.latestEpisodeAiredAt,
            overview: entry.overview,
            posterUrl: entry.posterUrl,
            providerIds: entry.providerIds,
          })),
        };
      }));

      settled.forEach((outcome, index) => {
        const runtime = activeRuntimes[index]!;
        if (outcome.status === 'fulfilled') {
          candidates.push(...outcome.value.entries);
          if (outcome.value.next !== null && (nextOffset === null || outcome.value.next < nextOffset)) {
            nextOffset = outcome.value.next;
          }
        } else {
          warnings.push(runtime.slot.serverName);
        }
      });

      const merged = mergeCatalogEntries(candidates, {
        participatingSlotCount: activeRuntimes.length,
        hasPartialFailure: warnings.length > 0,
        hasMorePages: nextOffset !== null || offset > 0,
      });
      const entries: MergedCatalogEntry[] = merged.groups.map(group => {
        const card = resolveCardPresentation(group, priorityOrder);
        const detail = resolveDetailTarget(group, priorityOrder);
        const cardRuntime = runtimes.get(card.slotId);
        const toRef = (source: CatalogCandidate): MergedSourceRef => {
          const rt = runtimes.get(source.slotId);
          return {
            slotId: source.slotId,
            pluginId: rt?.slot.pluginId ?? '',
            serverName: rt?.slot.serverName ?? source.slotId,
            itemId: source.itemId,
            playable: source.playable,
          };
        };
        return {
          key: group.key,
          domain,
          title: card.title,
          year: card.year ?? detail.target.year,
          premiereDate: card.premiereDate ?? detail.target.premiereDate,
          latestEpisodeAiredAt: card.latestEpisodeAiredAt ?? detail.target.latestEpisodeAiredAt,
          overview: card.overview || detail.target.overview || '',
          posterUrl: card.posterUrl ?? detail.target.posterUrl,
          providerIds: group.providerIds,
          cardSlotId: card.slotId,
          cardServerName: cardRuntime?.slot.serverName ?? card.slotId,
          targetSlotId: detail.target.slotId,
          targetItemId: detail.target.itemId,
          playable: !detail.metadataOnlyFallback,
          metadataOnlyFallback: detail.metadataOnlyFallback,
          playableSources: detail.playableAlternatives.map(toRef),
          allSources: group.sources.map(toRef),
        };
      });

      const sorted = sortByLatestRelease(entries, {
        excludeUnreleased: browseOptions.excludeUnreleased ?? true,
        nowMs: browseOptions.nowMs,
        locale,
      });
      return { entries: sorted, totalCountKnown: merged.totalCountKnown, warnings, nextOffset };
    },

    /**
     * On-demand lookup across enabled playable slots when opening a metadata-only entry
     * whose match was not in the current browse page. Strictly matches via conflict-free ProviderIds.
     */
    async resolvePlayableSources(entry: Pick<MergedCatalogEntry, 'domain' | 'title' | 'providerIds'>): Promise<MergedSourceRef[]> {
      const playableRuntimes = priorityOrder
        .map(id => runtimes.get(id))
        .filter((rt): rt is SlotRuntime => Boolean(rt && rt.slot.enabled && rt.slot.playable));
      if (!playableRuntimes.length) return [];

      const seed: CatalogCandidate = {
        slotId: '__seed__',
        itemId: '__seed__',
        domain: entry.domain,
        playable: false,
        title: entry.title,
        providerIds: entry.providerIds,
      };
      const candidates: CatalogCandidate[] = [seed];
      const settled = await Promise.allSettled(playableRuntimes.map(async rt => {
        const loader = entry.domain === 'movie' ? rt.session.browseMovies : rt.session.browseSeries;
        if (!loader) return [];
        const page = await loader(entry.title, 0, false);
        return page.entries.map((item): CatalogCandidate => ({
          slotId: rt.slot.slotId,
          itemId: item.id,
          domain: entry.domain,
          playable: true,
          title: item.title,
          year: item.year,
          premiereDate: item.premiereDate,
          overview: item.overview,
          providerIds: item.providerIds,
        }));
      }));
      for (const outcome of settled) {
        if (outcome.status === 'fulfilled') candidates.push(...outcome.value);
      }

      const { groups } = mergeCatalogEntries(candidates);
      const matched = groups.find(group => group.sources.some(src => src.slotId === '__seed__'));
      if (!matched) return [];
      const resolved = resolveDetailTarget(matched, priorityOrder);
      return resolved.playableAlternatives.map(source => {
        const rt = runtimes.get(source.slotId);
        return {
          slotId: source.slotId,
          pluginId: rt?.slot.pluginId ?? '',
          serverName: rt?.slot.serverName ?? source.slotId,
          itemId: source.itemId,
          playable: true,
        };
      });
    },
  };
}
