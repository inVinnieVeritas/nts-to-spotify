<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import CatalogSchedule from '../../../components/catalog-schedule.svelte';
	import CatalogPlaylistAutomation from '../../../components/catalog-playlist-automation.svelte';
	import CatalogCopyComparison from '../../../components/catalog-copy-comparison.svelte';
	import {
		copyComparisonIsCurrent,
		readCopyComparison,
		type CopyComparisonResult,
		type CopyComparisonStamp
	} from '$lib/utils/catalog-copy-comparison';
	import {
		Badge,
		Button,
		Icon,
		ImportToSpotify,
		LoginWithSpotify,
		Panel,
		Track
	} from '$components';
	import type { MatchedTrack } from '$lib/types';
	import { abortableDelay, createAbortScope, isAbortError } from '$lib/utils/abort';
	import {
		catalogBackupFilename,
		downloadCatalogProgressFile,
		downloadLatestCatalogProgress,
		readCatalogBackupFile,
		takeSelectedCatalogBackupFile
	} from '$lib/utils/catalog-backup.client';
	import {
		CatalogBackupValidationError,
		prepareCatalogBackupRestore,
		restoreCatalogProgressIfConfirmed
	} from '$lib/utils/catalog-backup';
	import {
		cloudSyncAvailable,
		cloudProgressExtendsLocal,
		CloudSyncError,
		forgetCloudCopy,
		loadCloudCopy,
		progressSignature,
		readCloudMarker,
		rememberCloudCopy,
		saveCloudCopy,
		type CloudCopy
	} from '$lib/utils/catalog-cloud.client';
	import {
		connectLocalCloud,
		isLocalCloudBridge,
		localCloudConnected
	} from '$lib/utils/catalog-cloud-bridge.client';
	import {
		downloadCatalogReviewCsv,
		getCatalogReviewTrackCount
	} from '$lib/utils/catalog-review-csv.client';
	import { getTrackPartMismatchWarning } from '$lib/utils/part-mismatch';
	import {
		applyDurableCatalogPlaylistLinkTransition,
		canCreateCatalogSpotifyPlaylist,
		captureCatalogProgress,
		createCatalogResetState,
		createGeneratedPlaylistText,
		formatCooldownDuration,
		formatSpotifyCooldownMessage,
		formatSpotifySessionMetricLines,
		getCatalogDisplayEpisodes,
		getCatalogEpisodeDateBounds,
		getCatalogEpisodeReviewTracks,
		getCatalogExportUris,
		getCatalogReviewFilterCounts,
		getCatalogSummaryCounts,
		getResumableEpisodeIndexes,
		isCatalogProgressCompatible,
		isSpotifyPlaylistId,
		isSystemicSpotifyResponseFailure,
		parseCatalogRetryAfter,
		parseCatalogSpotifyRateLimitReason,
		parseSpotifySessionMetrics,
		reconcileEpisodes,
		reconcileEpisodesPreservingSaved,
		restoreCatalogCreationPending,
		restoreCatalogPlaylistOrder,
		restoreCatalogLinkedPlaylistId,
		restoreCatalogRetryState,
		runCatalogWorkers,
		shouldApplyCatalogRestoration,
		shouldShowCatalogEpisodeForReview,
		shouldReturnEpisodeToPending,
		updateGeneratedPlaylistText,
		updateGeneratedPlaylistTextForCatalog,
		type CatalogReviewFilter,
		type CatalogProgress,
		type CatalogScanOutcome,
		type CatalogSpotifyRateLimitReason,
		type CatalogPlaylistLinkState,
		type EpisodeState,
		type PlaylistOrder,
		type SpotifySessionMetrics
	} from '$lib/utils/catalog-scan';
	import {
		createLatestSnapshotWriter,
		deleteCatalogPlaylistSync,
		deleteCatalogProgress,
		loadCatalogPlaylistSync,
		loadCatalogProgress,
		saveCatalogProgress
	} from '$lib/utils/catalog-progress.client';
	import type { CatalogPlaylistSyncRecord } from '$lib/utils/playlist-sync.client';
	import {
		CATALOG_SCAN_SESSION_CHECKPOINT_INTERVAL_MS,
		catalogScanOutcomeLabel,
		checkpointCatalogScanSession,
		emptyCatalogScanTiming,
		finalizeCatalogScanSession,
		formatCatalogScanClock,
		formatCatalogScanDuration,
		formatCatalogScanSessionSummary,
		liveCatalogScanDuration,
		recordCatalogMatchingRequestDuration,
		recordCatalogScanEpisodeOutcome,
		restoreCatalogScanTiming,
		startCatalogScanSession,
		type CatalogScanSessionOutcome,
		type CatalogScanTiming,
		type FinalizedCatalogScanSession
	} from '$lib/utils/catalog-scan-session';
	import {
		canStartSpotifySearch,
		shouldInterruptForGlobalSpotifySearchCooldown,
		SpotifySearchCooldownController,
		type SpotifySearchCooldownState
	} from '$lib/utils/spotify-search-cooldown.client';
	import type { PageData } from './$types';

	export let data: PageData;

	const BROWSER_EPISODE_TIMEOUT_MS = 3 * 60 * 1000 + 15_000;
	const MAX_AUTOMATIC_RATE_LIMITS = 3;
	const LONG_RETRY_AFTER_SECONDS = 60 * 60;
	const reviewFilters: Array<{ value: CatalogReviewFilter; label: string }> = [
		{ value: 'all', label: 'All' },
		{ value: 'selected', label: 'Selected' },
		{ value: 'primary-review', label: 'Primary review' },
		{ value: 'fallback-review', label: 'Fallback review' },
		{ value: 'no-candidates', label: 'No candidates' },
		{ value: 'part-mismatches', label: 'Part mismatches' },
		{ value: 'dismissed', label: 'Dismissed' }
	];

	const shortDate = (date: string) => {
		const [year, month, day] = date.slice(0, 10).split('-');
		return `${day}.${month}.${year.slice(2)}`;
	};

	const showDefaults = (pageData: PageData, order: PlaylistOrder = 'latest-first') => {
		const first = pageData.episodes[0];
		const last = pageData.episodes[pageData.episodes.length - 1];
		const generated = createGeneratedPlaylistText(pageData.name, pageData.episodes, order);
		return {
			first,
			last,
			stamp: generated.dateStamp,
			title: generated.title,
			description: generated.description
		};
	};

	const initialDefaults = showDefaults(data);
	let firstEpisode = initialDefaults.first;
	let lastEpisode = initialDefaults.last;
	let dateStamp = initialDefaults.stamp;
	let playlistTitle = initialDefaults.title;
	let playlistDescription = initialDefaults.description;
	let publicPlaylist = false;
	let playlistOrder: PlaylistOrder = 'latest-first';
	let linkedPlaylistId: string | undefined;
	let playlistCreationPending = false;
	let playlistSyncRecord: CatalogPlaylistSyncRecord | undefined;
	let scanning = false;
	let scanMessage = '';
	let backgroundScanActive = false;
	let restored = false;
	let persistenceAvailable = true;
	let cooldownUntil = 0;
	let cooldownRemaining = 0;
	let catalogCooldownReason: CatalogSpotifyRateLimitReason = 'rate-limited';
	let cooldownReason: CatalogSpotifyRateLimitReason = 'rate-limited';
	let globalCooldown: SpotifySearchCooldownState | null = null;
	let pausedByRateLimit = false;
	let spotifySessionMetrics: SpotifySessionMetrics | null = null;
	let cancelRequested = false;
	let automaticRateLimitCount = 0;
	let scanController: AbortController | undefined;
	let cooldownTimer: ReturnType<typeof setInterval> | undefined;
	let unsubscribeGlobalCooldown: (() => void) | undefined;
	let mounted = false;
	let destroyed = false;
	let skipDestroyPersistence = false;
	let progressTransferBusy = false;
	let progressReplacementAlias: string | undefined;
	let progressTransferMessage = '';
	let progressTransferError = '';
	let progressFileInput: HTMLInputElement;
	let cloudState: 'local' | 'checking' | 'active' | 'upload' | 'conflict' | 'unavailable' = 'local';
	let cloudCopy: CloudCopy | null = null;
	let cloudVersion: string | null = null;
	let cloudBusy = false;
	let cloudTimer: ReturnType<typeof setTimeout> | undefined;
	let cloudRefreshTimer: ReturnType<typeof setInterval> | undefined;
	let lastCloudCheckAt = 0;
	let localProgressRevision = 0;
	let comparisonOpen = false;
	let comparisonRequest = 0;
	let comparisonBusy = false;
	let comparisonResult: CopyComparisonResult | undefined;
	let comparisonRevision = 0;
	let comparisonStale = false;
	$: if (
		comparisonOpen &&
		comparisonResult?.status === 'ready' &&
		comparisonRevision !== localProgressRevision
	)
		comparisonStale = true;
	$: comparisonBlocked =
		comparisonOpen && (comparisonBusy || comparisonStale || comparisonResult?.status !== 'ready');

	let bridgeConnected = false;
	let activeShowAlias = data.showAlias;
	let activeShowName = data.name;
	let activeShowCover = data.cover;
	let showGeneration = 0;
	let reviewFilter: CatalogReviewFilter = 'all';
	let scanTiming: CatalogScanTiming = emptyCatalogScanTiming();
	let scanMonotonicStartedAt: number | undefined;
	let scanSessionStartPersistence: Promise<void> | undefined;
	let lastScanCheckpointMonotonic = 0;
	let liveScanDurationMs = 0;
	let latestScanSession: FinalizedCatalogScanSession | undefined;
	const activeEpisodeControllers = new Map<number, AbortController>();
	const globalCooldownController = new SpotifySearchCooldownController();

	let episodes: EpisodeState[] = reconcileEpisodes(data.episodes);
	let displayEpisodes = getCatalogDisplayEpisodes(episodes, playlistOrder);

	const monotonicNow = () => globalThis.performance?.now?.() ?? Date.now();
	const activeScanDuration = () =>
		scanTiming.active && scanMonotonicStartedAt !== undefined
			? liveCatalogScanDuration(scanMonotonicStartedAt, monotonicNow())
			: (scanTiming.active?.activeDurationMs ?? 0);
	const scanTimingCheckpoint = () =>
		checkpointCatalogScanSession(scanTiming, Date.now(), activeScanDuration());
	const refreshScanSessionPresentation = () => {
		liveScanDurationMs = activeScanDuration();
		latestScanSession = scanTiming.history[0];
	};

	const formatScanStartedAt = (timestamp: number) =>
		new Intl.DateTimeFormat(undefined, {
			dateStyle: 'medium',
			timeStyle: 'short'
		}).format(new Date(timestamp));
	const finalizeActiveScanSession = (outcome: CatalogScanSessionOutcome) => {
		const finalized = finalizeCatalogScanSession(
			scanTiming,
			outcome,
			Date.now(),
			activeScanDuration()
		);
		scanTiming = finalized.timing;
		scanMonotonicStartedAt = undefined;
		liveScanDurationMs = 0;
		latestScanSession = finalized.timing.history[0];
		return finalized.session;
	};
	const beginActiveScanSession = () => {
		const startedAt = Date.now();
		scanTiming = startCatalogScanSession(scanTiming, startedAt);
		scanMonotonicStartedAt = monotonicNow();
		lastScanCheckpointMonotonic = scanMonotonicStartedAt;
		liveScanDurationMs = 0;
		latestScanSession = scanTiming.history[0];
		const pendingPersistence = persistProgress(true);
		scanSessionStartPersistence = pendingPersistence;
		void pendingPersistence.then(
			() => {
				if (scanSessionStartPersistence === pendingPersistence)
					scanSessionStartPersistence = undefined;
			},
			() => {
				if (scanSessionStartPersistence === pendingPersistence)
					scanSessionStartPersistence = undefined;
			}
		);
		return pendingPersistence;
	};

	const snapshotWriter = createLatestSnapshotWriter(
		saveCatalogProgress,
		(_cause, failedSnapshot) => {
			if (failedSnapshot.showAlias !== activeShowAlias) return;
			persistenceAvailable = false;
			scanMessage = 'Progress could not be saved in this browser.';
		}
	);
	const cloudWriter = createLatestSnapshotWriter(
		async (snapshot: CatalogProgress) => {
			if (cloudState !== 'active' || snapshot.showAlias !== activeShowAlias) return;
			try {
				const version = await saveCloudCopy(snapshot, cloudVersion);
				cloudVersion = version;
				cloudCopy = { version, progress: snapshot };
				await rememberCloudCopy(snapshot, version);
			} catch (cause) {
				cloudState =
					cause instanceof CloudSyncError && cause.reason === 'conflict'
						? 'conflict'
						: 'unavailable';
				if (cloudState === 'conflict') {
					try {
						const latest = await loadCloudCopy(snapshot.showAlias);
						if (snapshot.showAlias === activeShowAlias) {
							cloudCopy = latest;
							cloudVersion = latest?.version ?? null;
						}
					} catch {
						cloudState = 'unavailable';
					}
				}
				cloudWriter.discardPending();
			}
		},
		() => {
			cloudState = 'unavailable';
		}
	);

	const queueCloudSave = () => {
		if (cloudState !== 'active') return;
		if (cloudTimer) clearTimeout(cloudTimer);
		cloudTimer = setTimeout(() => {
			cloudTimer = undefined;
			if (cloudState === 'active') cloudWriter.enqueue(currentProgressSnapshot());
		}, 2_000);
	};

	const currentProgressSnapshot = () =>
		captureCatalogProgress(
			activeShowAlias,
			episodes,
			{
				title: playlistTitle,
				description: playlistDescription,
				public: publicPlaylist,
				order: playlistOrder,
				...(linkedPlaylistId ? { linkedPlaylistId } : {}),
				...(!linkedPlaylistId && playlistCreationPending ? { creationPending: true } : {})
			},
			{ cooldownUntil, pausedByRateLimit },
			{
				showName: activeShowName,
				...(activeShowCover ? { showCover: activeShowCover } : {})
			},
			scanTimingCheckpoint()
		);

	const closeCopyComparison = () => {
		comparisonRequest += 1;
		comparisonOpen = false;
		comparisonBusy = false;
		comparisonResult = undefined;
		comparisonStale = false;
	};

	const toggleCopyComparison = () =>
		comparisonOpen ? closeCopyComparison() : refreshCopyComparison();

	const readComparisonBrowser = (alias: string) =>
		loadCatalogProgress(alias, { existingOnly: true });

	const refreshCopyComparison = async () => {
		if (
			cloudState !== 'conflict' ||
			comparisonBusy ||
			cloudBusy ||
			scanning ||
			progressTransferBusy
		)
			return;
		const alias = activeShowAlias;
		const revision = localProgressRevision;
		const request = ++comparisonRequest;
		comparisonOpen = true;
		comparisonBusy = true;
		comparisonStale = false;
		comparisonResult = undefined;
		try {
			const result = await readCopyComparison(
				currentProgressSnapshot(),
				() => loadCloudCopy(alias),
				() => readComparisonBrowser(alias)
			);
			if (destroyed || request !== comparisonRequest) return;
			comparisonRevision = revision;
			comparisonResult = result;
			comparisonStale = revision !== localProgressRevision;
		} catch {
			if (!destroyed && request === comparisonRequest)
				comparisonResult = { status: 'error', message: 'The browser copy could not be read.' };
		} finally {
			if (request === comparisonRequest) comparisonBusy = false;
		}
	};

	const matchesComparison = async (
		stamp: CopyComparisonStamp,
		remote: CloudCopy | null,
		alias: string
	) => {
		try {
			const saved = await readComparisonBrowser(alias);
			return (
				!destroyed &&
				alias === activeShowAlias &&
				!comparisonStale &&
				comparisonRevision === localProgressRevision &&
				copyComparisonIsCurrent(stamp, currentProgressSnapshot(), saved, remote)
			);
		} catch {
			return false;
		}
	};

	const checkCopyComparison = async () => {
		if (comparisonBusy || comparisonStale || comparisonResult?.status !== 'ready' || cloudBusy)
			return;
		const request = comparisonRequest;
		const alias = activeShowAlias;
		const stamp = comparisonResult.stamp;
		comparisonBusy = true;
		try {
			const remote = await loadCloudCopy(alias);
			const current = await matchesComparison(stamp, remote, alias);
			if (!destroyed && request === comparisonRequest && !current) comparisonStale = true;
		} catch {
			if (!destroyed && request === comparisonRequest) comparisonStale = true;
		} finally {
			if (request === comparisonRequest) comparisonBusy = false;
		}
	};

	const persistProgress = (waitForSave = false) => {
		localProgressRevision += 1;
		if (!restored || !persistenceAvailable || progressReplacementAlias === activeShowAlias) {
			return Promise.resolve();
		}
		skipDestroyPersistence = false;
		const snapshot = currentProgressSnapshot();
		snapshotWriter.enqueue(snapshot);
		queueCloudSave();
		return waitForSave ? snapshotWriter.flush() : Promise.resolve();
	};

	const initializeCloud = async (
		local: CatalogProgress | null,
		showAlias: string,
		generation: number
	) => {
		if (
			!data.user ||
			!cloudSyncAvailable(data.user.id) ||
			comparisonOpen ||
			cloudBusy ||
			cloudState === 'checking'
		)
			return;
		const revision = localProgressRevision;
		const previousState = cloudState;
		const previousVersion = cloudVersion;
		const view = currentProgressSnapshot();
		const current = () =>
			!destroyed &&
			shouldApplyCatalogRestoration(showAlias, generation, activeShowAlias, showGeneration) &&
			revision === localProgressRevision &&
			!scanning &&
			!progressTransferBusy;
		lastCloudCheckAt = Date.now();
		cloudState = 'checking';
		try {
			const remote = await loadCloudCopy(showAlias);
			if (!current()) return;
			cloudCopy = remote;
			cloudVersion = remote?.version ?? null;
			if (!remote) {
				cloudState = 'upload';
				return;
			}
			if (!local) {
				await useCloudCopy(false, remote, current);
				return;
			}
			const [localSignature, remoteSignature, viewSignature] = await Promise.all([
				progressSignature(local),
				progressSignature(remote.progress),
				progressSignature(view)
			]);
			if (!current()) return;
			const marker = readCloudMarker(showAlias);
			if (localSignature === remoteSignature) {
				cloudState = 'active';
				await rememberCloudCopy(local, remote.version);
				if (current() && viewSignature !== remoteSignature) queueCloudSave();
			} else if (marker?.version === remote.version) {
				cloudState = 'active';
				if (viewSignature !== remoteSignature) cloudWriter.enqueue(view);
			} else if (
				(marker?.signature === localSignature && viewSignature === localSignature) ||
				cloudProgressExtendsLocal(view, remote.progress)
			) {
				// Remote-only changes or strictly additive scan results can refresh safely.
				if (!playlistSyncRecord || playlistSyncRecord.phase === 'completed')
					await useCloudCopy(false, remote, current);
				else cloudState = 'conflict';
			} else {
				cloudState = 'conflict';
			}
		} catch {
			if (shouldApplyCatalogRestoration(showAlias, generation, activeShowAlias, showGeneration))
				cloudState = 'unavailable';
		} finally {
			if (
				shouldApplyCatalogRestoration(showAlias, generation, activeShowAlias, showGeneration) &&
				cloudState === 'checking'
			) {
				cloudVersion = previousVersion;
				cloudState = previousState;
				if (cloudState === 'active') queueCloudSave();
			}
		}
	};

	const useCloudCopy = async (
		confirmReplacement = true,
		verifiedCopy?: CloudCopy,
		current: () => boolean = () => true
	) => {
		if (cloudBusy || scanning || (confirmReplacement && comparisonBlocked)) return;
		const stamp =
			confirmReplacement && comparisonOpen && comparisonResult?.status === 'ready'
				? comparisonResult.stamp
				: undefined;
		if (!cloudCopy && !stamp) return;
		if (
			confirmReplacement &&
			!window.confirm(
				'Replace this browser’s progress with the cloud copy? Download a backup first if you want to keep both.'
			)
		)
			return;
		cloudBusy = true;
		try {
			const alias = activeShowAlias;
			const revision = localProgressRevision;
			const canApply = () =>
				current() && alias === activeShowAlias && !destroyed && revision === localProgressRevision;
			if (cloudTimer) clearTimeout(cloudTimer);
			cloudWriter.discardPending();
			await cloudWriter.flush();
			await snapshotWriter.flush();
			const latest = verifiedCopy ?? (await loadCloudCopy(alias));
			if (stamp && !(await matchesComparison(stamp, latest, alias))) {
				comparisonStale = true;
				return;
			}
			if (!canApply() || !latest) return;
			await saveCatalogProgress(latest.progress);
			if (!canApply()) return;
			await deleteCatalogPlaylistSync(alias);
			await rememberCloudCopy(latest.progress, latest.version);
			if (!canApply()) return;
			const appliedGeneration = await initializeShow(data);
			if (appliedGeneration !== showGeneration || alias !== activeShowAlias || destroyed) return;
			cloudCopy = latest;
			cloudVersion = latest.version;
			cloudState = 'active';
			if (
				(await progressSignature(currentProgressSnapshot())) !==
				(await progressSignature(latest.progress))
			)
				queueCloudSave();
		} catch {
			if (stamp && comparisonOpen) comparisonStale = true;
			else cloudState = 'unavailable';
		} finally {
			cloudBusy = false;
		}
	};

	const refreshCloudProgress = async () => {
		if (comparisonOpen) {
			if (document.visibilityState !== 'hidden') await checkCopyComparison();
			return;
		}
		if (
			!data.user ||
			!cloudSyncAvailable(data.user.id) ||
			document.visibilityState === 'hidden' ||
			!restored ||
			scanning ||
			cloudBusy ||
			progressTransferBusy ||
			!persistenceAvailable ||
			cloudState === 'checking' ||
			Date.now() - lastCloudCheckAt < 30_000 ||
			(playlistSyncRecord && playlistSyncRecord.phase !== 'completed')
		)
			return;
		const alias = activeShowAlias;
		const generation = showGeneration;
		try {
			await cloudWriter.flush();
			await snapshotWriter.flush();
			const local = await loadCatalogProgress(alias);
			if (!destroyed && alias === activeShowAlias && generation === showGeneration)
				await initializeCloud(local, alias, generation);
		} catch {
			if (!destroyed && alias === activeShowAlias && generation === showGeneration)
				cloudState = 'unavailable';
		}
	};

	const uploadBrowserCopy = async () => {
		if (cloudBusy || scanning || !restored || !persistenceAvailable || comparisonBlocked) return;
		const stamp =
			comparisonOpen && comparisonResult?.status === 'ready' ? comparisonResult.stamp : undefined;
		if (
			(cloudCopy || stamp) &&
			!window.confirm(
				'Replace the cloud copy with this browser’s progress? Download a backup of the cloud copy first if you need it.'
			)
		)
			return;
		cloudBusy = true;
		try {
			await snapshotWriter.flush();
			const snapshot = currentProgressSnapshot();
			const remote = await loadCloudCopy(snapshot.showAlias);
			if (stamp && !(await matchesComparison(stamp, remote, snapshot.showAlias))) {
				comparisonStale = true;
				return;
			}
			if ((remote?.version ?? null) !== (stamp?.cloudVersion ?? cloudVersion)) {
				cloudCopy = remote;
				cloudVersion = remote?.version ?? null;
				throw new CloudSyncError('conflict');
			}
			const version = await saveCloudCopy(snapshot, remote?.version ?? null);
			cloudVersion = version;
			cloudCopy = { version, progress: snapshot };
			await rememberCloudCopy(snapshot, version);
			closeCopyComparison();
			cloudState = 'active';
		} catch (cause) {
			if (stamp && comparisonOpen) comparisonStale = true;
			else
				cloudState =
					cause instanceof CloudSyncError && cause.reason === 'conflict'
						? 'conflict'
						: 'unavailable';
		} finally {
			cloudBusy = false;
		}
	};

	const retryCloud = async () => {
		if (cloudBusy || scanning) return;
		await initializeCloud(
			await loadCatalogProgress(activeShowAlias),
			activeShowAlias,
			showGeneration
		);
	};

	const captureAndPersistReview = () => void persistProgress();
	const captureAndPersistTrackReview = () => {
		episodes = episodes;
		captureAndPersistReview();
	};
	const persistPlaylistStateDurably = async () => {
		if (!restored || !persistenceAvailable || progressReplacementAlias === activeShowAlias) {
			return false;
		}
		const alias = activeShowAlias;
		const generation = showGeneration;
		await snapshotWriter.flush();
		if (
			!persistenceAvailable ||
			!shouldApplyCatalogRestoration(alias, generation, activeShowAlias, showGeneration)
		) {
			return false;
		}
		try {
			await saveCatalogProgress(currentProgressSnapshot());
			return shouldApplyCatalogRestoration(alias, generation, activeShowAlias, showGeneration);
		} catch {
			if (shouldApplyCatalogRestoration(alias, generation, activeShowAlias, showGeneration)) {
				persistenceAvailable = false;
				scanMessage = 'Progress could not be saved in this browser.';
			}
			return false;
		}
	};
	const applyPlaylistLinkState = (state: CatalogPlaylistLinkState) => {
		localProgressRevision += 1;
		linkedPlaylistId = state.linkedPlaylistId;
		playlistCreationPending = state.creationPending;
		if (state.public !== undefined) publicPlaylist = state.public;
	};
	const durablePlaylistTransition = (
		next: CatalogPlaylistLinkState,
		failure: CatalogPlaylistLinkState
	) => {
		const alias = activeShowAlias;
		const generation = showGeneration;
		return applyDurableCatalogPlaylistLinkTransition(
			next,
			failure,
			applyPlaylistLinkState,
			persistPlaylistStateDurably,
			() => shouldApplyCatalogRestoration(alias, generation, activeShowAlias, showGeneration)
		);
	};
	const preparePlaylistCreation = async () => {
		if (
			!canCreateCatalogSpotifyPlaylist({
				linkedPlaylistId,
				creationPending: playlistCreationPending
			})
		) {
			return false;
		}
		return durablePlaylistTransition({ creationPending: true }, { creationPending: false });
	};
	const persistLinkedPlaylist = async (playlistId: string) => {
		if (!isSpotifyPlaylistId(playlistId)) return false;
		return durablePlaylistTransition(
			{ linkedPlaylistId: playlistId, creationPending: false },
			{ linkedPlaylistId: playlistId, creationPending: true }
		);
	};
	const persistExistingPlaylist = async (playlistId: string, isPublic: boolean) => {
		if (!isSpotifyPlaylistId(playlistId) || linkedPlaylistId || playlistCreationPending || scanning)
			return false;
		const linked = await durablePlaylistTransition(
			{ linkedPlaylistId: playlistId, creationPending: false, public: isPublic },
			{ creationPending: false, public: publicPlaylist }
		);
		if (linked) queueCloudSave();
		return linked;
	};
	const clearPlaylistCreationPending = async () => {
		return durablePlaylistTransition(
			{ creationPending: false },
			{ creationPending: playlistCreationPending }
		);
	};
	const forgetPlaylist = async () => {
		const forgotten = await durablePlaylistTransition(
			{ creationPending: false },
			{ linkedPlaylistId, creationPending: playlistCreationPending }
		);
		if (!forgotten) return false;
		try {
			await deleteCatalogPlaylistSync(activeShowAlias);
			playlistSyncRecord = undefined;
			return true;
		} catch {
			return false;
		}
	};
	const changePlaylistOrder = (event: Event) => {
		const nextOrder: PlaylistOrder =
			(event.currentTarget as HTMLSelectElement).value === 'oldest-first'
				? 'oldest-first'
				: 'latest-first';
		const previousGenerated = createGeneratedPlaylistText(data.name, data.episodes, playlistOrder);
		const nextGenerated = createGeneratedPlaylistText(data.name, data.episodes, nextOrder);
		const updatedText = updateGeneratedPlaylistText(
			{ title: playlistTitle, description: playlistDescription },
			previousGenerated,
			nextGenerated
		);
		playlistOrder = nextOrder;
		dateStamp = nextGenerated.dateStamp;
		playlistTitle = updatedText.title;
		playlistDescription = updatedText.description;
		captureAndPersistReview();
	};

	const updateSpotifySessionMetrics = (payload: unknown) => {
		const parsed = parseSpotifySessionMetrics(payload);
		if (parsed) spotifySessionMetrics = parsed;
	};

	const effectiveCooldownState = (): {
		cooldownUntil: number;
		category: CatalogSpotifyRateLimitReason;
	} | null => {
		const now = Date.now();
		const localActive = cooldownUntil > now;
		const currentGlobalCooldown = globalCooldown;
		const globalActive = currentGlobalCooldown && currentGlobalCooldown.cooldownUntil > now;
		if (!localActive && !globalActive) return null;
		if (
			currentGlobalCooldown &&
			globalActive &&
			(!localActive || currentGlobalCooldown.cooldownUntil >= cooldownUntil)
		) {
			return {
				cooldownUntil: currentGlobalCooldown.cooldownUntil,
				category: currentGlobalCooldown.category
			};
		}
		return { cooldownUntil, category: catalogCooldownReason };
	};

	const scanEpisode = async (
		index: number,
		parentSignal: AbortSignal,
		generation: number,
		showAlias: string
	): Promise<CatalogScanOutcome> => {
		if (generation !== showGeneration || showAlias !== activeShowAlias) {
			return { type: 'cancelled' };
		}

		if (!canStartSpotifySearch(globalCooldown)) return { type: 'cancelled' };

		const scope = createAbortScope(parentSignal, BROWSER_EPISODE_TIMEOUT_MS);
		activeEpisodeControllers.set(index, scope.controller);
		const episodeAlias = episodes[index].episodeAlias;
		episodes[index].status = 'scanning';
		episodes[index].error = undefined;
		episodes = episodes;
		void persistProgress();
		const requestStartedAt = monotonicNow();
		let requestMeasured = false;
		const finishRequestMeasurement = () => {
			if (requestMeasured) return;
			requestMeasured = true;
			scanTiming = recordCatalogMatchingRequestDuration(
				scanTiming,
				liveCatalogScanDuration(requestStartedAt, monotonicNow())
			);
		};

		try {
			const response = await fetch('/api/nts/matches', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					show: showAlias,
					episode: episodeAlias
				}),
				signal: scope.signal
			});
			if (generation !== showGeneration || showAlias !== activeShowAlias) {
				return { type: 'cancelled' };
			}
			if (response.status === 429) {
				const payload = await response.json().catch(() => null);
				finishRequestMeasurement();
				updateSpotifySessionMetrics(payload);
				const retryNow = Date.now();
				const retryAfterSeconds = parseCatalogRetryAfter(
					payload,
					response.headers.get('Retry-After'),
					retryNow
				);
				const reason = parseCatalogSpotifyRateLimitReason(
					payload && typeof payload === 'object' && 'reason' in payload
						? (payload as { reason: unknown }).reason
						: undefined
				);
				const receivedCooldownUntil = retryNow + retryAfterSeconds * 1000;
				cooldownUntil = Math.max(cooldownUntil, receivedCooldownUntil);
				catalogCooldownReason = reason;
				cooldownReason = reason;
				globalCooldown = globalCooldownController.extend(receivedCooldownUntil, reason);
				const activeCooldown = effectiveCooldownState();
				cooldownRemaining = activeCooldown
					? Math.max(1, Math.ceil((activeCooldown.cooldownUntil - Date.now()) / 1000))
					: 0;
				episodes[index].status = 'rate-limited';
				episodes[index].error = 'Waiting for Spotify';
				episodes = episodes;
				void persistProgress();
				return {
					type: 'rate-limited',
					retryAfterSeconds,
					requiresManualResume: retryAfterSeconds > LONG_RETRY_AFTER_SECONDS,
					reason
				};
			}
			if (response.status === 502 || response.status === 503) {
				const payload = await response.json().catch(() => null);
				finishRequestMeasurement();
				updateSpotifySessionMetrics(payload);
				if (isSystemicSpotifyResponseFailure(payload)) {
					backgroundScanActive = payload?.reason === 'background-scan-active';
					episodes[index].status = 'pending';
					episodes[index].error = undefined;
					episodes = episodes;
					void persistProgress();
					return { type: 'systemic-spotify-failure' };
				}
			}
			if (!response.ok) {
				finishRequestMeasurement();
				throw new Error(`Request failed (${response.status})`);
			}

			const result = (await response.json()) as {
				tracks: MatchedTrack[];
				spotifySessionMetrics?: unknown;
			};
			finishRequestMeasurement();
			updateSpotifySessionMetrics(result);
			if (generation !== showGeneration || showAlias !== activeShowAlias) {
				return { type: 'cancelled' };
			}
			episodes[index].tracks = result.tracks.map((track) => ({
				...track,
				selectedMatch: track.matches[0]?.uri || null,
				checked: track.confident
			}));
			episodes[index].status = 'done';
			episodes[index].error = undefined;
			episodes = episodes;
			scanTiming = recordCatalogScanEpisodeOutcome(scanTiming, 'successful');
			await persistProgress(true);
			return { type: 'done' };
		} catch (cause) {
			finishRequestMeasurement();
			if (generation !== showGeneration || showAlias !== activeShowAlias) {
				return { type: 'cancelled' };
			}
			if (isAbortError(cause) && !scope.didTimeout()) {
				episodes[index].status = 'pending';
				episodes[index].error = undefined;
				episodes = episodes;
				void persistProgress();
				return { type: 'cancelled' };
			}
			episodes[index].status = 'error';
			episodes[index].error = scope.didTimeout()
				? 'Episode scan timed out.'
				: 'Could not scan this episode.';
			episodes = episodes;
			scanTiming = recordCatalogScanEpisodeOutcome(scanTiming, 'failed');
			void persistProgress();
			return { type: 'failed' };
		} finally {
			finishRequestMeasurement();
			scope.cleanup();
			if (activeEpisodeControllers.get(index) === scope.controller) {
				activeEpisodeControllers.delete(index);
			}
		}
	};

	const abortActiveEpisodes = () => {
		for (const controller of activeEpisodeControllers.values()) controller.abort();
	};

	const waitForCooldown = async (signal: AbortSignal) => {
		let activeCooldown = effectiveCooldownState();
		while (activeCooldown) {
			cooldownRemaining = Math.max(
				1,
				Math.ceil((activeCooldown.cooldownUntil - Date.now()) / 1000)
			);
			await abortableDelay(Math.min(1000, activeCooldown.cooldownUntil - Date.now()), signal);
			activeCooldown = effectiveCooldownState();
		}
		cooldownRemaining = 0;
		let sessionPersistence = scanSessionStartPersistence;
		if (scanning && !signal.aborted && !scanTiming.active) {
			sessionPersistence = beginActiveScanSession();
		}
		if (sessionPersistence) await sessionPersistence;
	};

	const updateCooldownRemaining = () => {
		const cooldownWasActive = cooldownRemaining > 0;
		globalCooldown = globalCooldownController.clearExpired();
		const activeCooldown = effectiveCooldownState();
		cooldownRemaining = activeCooldown
			? Math.max(1, Math.ceil((activeCooldown.cooldownUntil - Date.now()) / 1000))
			: 0;
		if (activeCooldown) cooldownReason = activeCooldown.category;
		if (cooldownWasActive && cooldownRemaining === 0 && pausedByRateLimit) {
			scanMessage = 'Scan paused. Resume is now available.';
		}
	};

	const applyGlobalCooldown = (state: SpotifySearchCooldownState | null) => {
		const shouldInterrupt = shouldInterruptForGlobalSpotifySearchCooldown(
			state,
			cooldownUntil,
			scanning
		);
		globalCooldown = state;
		updateCooldownRemaining();
		if (shouldInterrupt) {
			pausedByRateLimit = true;
			scanController?.abort();
			abortActiveEpisodes();
		}
	};

	const updatePageTimers = () => {
		updateCooldownRemaining();
		if (!scanning || !scanTiming.active || scanMonotonicStartedAt === undefined) return;
		const currentMonotonic = monotonicNow();
		liveScanDurationMs = liveCatalogScanDuration(scanMonotonicStartedAt, currentMonotonic);
		if (
			currentMonotonic - lastScanCheckpointMonotonic >=
			CATALOG_SCAN_SESSION_CHECKPOINT_INTERVAL_MS
		) {
			lastScanCheckpointMonotonic = currentMonotonic;
			void persistProgress();
		}
	};

	const scanCatalog = async (requestedIndexes?: number[]) => {
		if (scanning || !restored || progressTransferBusy) return;
		updateCooldownRemaining();
		if (cooldownRemaining > 0) {
			scanMessage = formatSpotifyCooldownMessage(cooldownReason, cooldownRemaining);
			return;
		}
		const queue = (requestedIndexes || getResumableEpisodeIndexes(episodes)).filter(
			(index) => episodes[index]?.status !== 'done'
		);
		if (queue.length === 0) return;

		scanning = true;
		cancelRequested = false;
		pausedByRateLimit = false;
		automaticRateLimitCount = 0;
		scanMessage = '';
		backgroundScanActive = false;
		const sessionPersistence = beginActiveScanSession();
		const currentScanController = new AbortController();
		scanController = currentScanController;
		const currentGeneration = showGeneration;
		const currentShowAlias = activeShowAlias;
		let systemicSpotifyFailure = false;
		let workerFailure = false;
		const systemicallyAffectedIndexes = new Set<number>();
		await sessionPersistence;
		if (currentGeneration !== showGeneration || currentShowAlias !== activeShowAlias) return;
		await runCatalogWorkers({
			indexes: queue,
			concurrency: 2,
			signal: currentScanController.signal,
			waitUntilReady: waitForCooldown,
			scanEpisode: (index, signal) =>
				scanEpisode(index, signal, currentGeneration, currentShowAlias),
			onRateLimit: (_index, outcome) => {
				automaticRateLimitCount += 1;
				abortActiveEpisodes();
				finalizeActiveScanSession('spotify-cooldown');
				void persistProgress();

				if (outcome.requiresManualResume || automaticRateLimitCount >= MAX_AUTOMATIC_RATE_LIMITS) {
					pausedByRateLimit = true;
					currentScanController.abort();
				}
			},
			onSystemicSpotifyFailure: (index) => {
				systemicSpotifyFailure = true;
				systemicallyAffectedIndexes.add(index);
				for (const activeIndex of activeEpisodeControllers.keys()) {
					systemicallyAffectedIndexes.add(activeIndex);
				}
				abortActiveEpisodes();
				currentScanController.abort();
			}
		}).catch((cause) => {
			if (!isAbortError(cause)) workerFailure = true;
		});
		if (currentGeneration !== showGeneration || currentShowAlias !== activeShowAlias) return;
		for (const [index, episode] of episodes.entries()) {
			if (
				shouldReturnEpisodeToPending(
					episode.status,
					systemicSpotifyFailure && systemicallyAffectedIndexes.has(index)
				)
			) {
				episode.status = 'pending';
				episode.error = undefined;
			}
		}
		episodes = episodes;
		scanning = false;
		updateCooldownRemaining();
		const sessionHadEpisodeFailures = (scanTiming.active?.failedEpisodes ?? 0) > 0;
		const sessionOutcome: CatalogScanSessionOutcome = cancelRequested
			? 'cancelled'
			: pausedByRateLimit
				? 'spotify-cooldown'
				: systemicSpotifyFailure || workerFailure || sessionHadEpisodeFailures
					? 'failed'
					: 'completed';
		finalizeActiveScanSession(sessionOutcome);
		if (cancelRequested) scanMessage = 'Scan cancelled. Completed episodes were saved.';
		else if (backgroundScanActive)
			scanMessage =
				'An automatic scan is running. Pause automatic scans and try again once its current episode finishes.';
		else if (systemicSpotifyFailure)
			scanMessage = 'Spotify search is unavailable. Scan paused; pending episodes can be retried.';
		else if (pausedByRateLimit)
			scanMessage =
				cooldownRemaining > 0
					? 'Scan paused. Resume will become available when the cooldown ends.'
					: 'Scan paused. Resume is now available.';
		else if (episodes.some(({ status }) => status === 'error'))
			scanMessage = 'Scan finished with some errors. Retry failed episodes when ready.';
		else
			scanMessage =
				'Catalogue scan complete. Review unchecked and unmatched tracks before importing.';
		await persistProgress(true);
	};

	const cancelScan = () => {
		if (!scanning) return;
		cancelRequested = true;
		scanController?.abort();
		abortActiveEpisodes();
	};

	const clearProgressTransferMessage = () => {
		progressTransferMessage = '';
		progressTransferError = '';
	};

	const downloadProgress = async () => {
		if (!restored || progressTransferBusy) return;
		clearProgressTransferMessage();
		progressTransferBusy = true;
		try {
			await downloadLatestCatalogProgress({
				flush: snapshotWriter.flush,
				capture: currentProgressSnapshot,
				enqueue: (snapshot) => {
					if (persistenceAvailable) snapshotWriter.enqueue(snapshot);
				},
				download: (snapshot) =>
					downloadCatalogProgressFile(snapshot, catalogBackupFilename(snapshot.showAlias))
			});
			progressTransferMessage = 'Progress backup downloaded.';
		} catch {
			progressTransferError = 'The progress backup could not be downloaded.';
		} finally {
			progressTransferBusy = false;
		}
	};

	const chooseProgressBackup = () => {
		if (progressTransferBusy || scanning) return;
		progressFileInput?.click();
	};

	const restoreProgress = async (event: Event) => {
		const input = event.currentTarget as HTMLInputElement;
		const file = takeSelectedCatalogBackupFile(input);
		if (!file || progressTransferBusy || scanning) return;
		clearProgressTransferMessage();

		progressTransferBusy = true;
		const importAlias = activeShowAlias;
		const importGeneration = showGeneration;
		const importCatalog = data.episodes;
		let replacementStarted = false;
		let replacementSucceeded = false;
		try {
			const prepared = prepareCatalogBackupRestore(
				await readCatalogBackupFile(file),
				importAlias,
				importCatalog
			);
			if (cloudTimer) clearTimeout(cloudTimer);
			cloudTimer = undefined;
			cloudWriter.discardPending();
			await cloudWriter.flush();
			if (
				destroyed ||
				!shouldApplyCatalogRestoration(
					importAlias,
					importGeneration,
					activeShowAlias,
					showGeneration
				)
			) {
				return;
			}
			replacementSucceeded = await restoreCatalogProgressIfConfirmed(prepared, {
				confirm: () =>
					window.confirm(
						'Restore this backup and replace the saved progress for the current show?'
					),
				beforePersist: () => {
					progressReplacementAlias = importAlias;
					replacementStarted = true;
					if (cloudState === 'active') cloudState = 'conflict';
					snapshotWriter.discardPending();
				},
				persist: saveCatalogProgress,
				apply: (restoredProgress) => {
					if (
						destroyed ||
						!shouldApplyCatalogRestoration(
							importAlias,
							importGeneration,
							activeShowAlias,
							showGeneration
						)
					) {
						return;
					}
					episodes = restoredProgress.episodes;
					playlistOrder = restoredProgress.playlistOrder;
					playlistTitle = restoredProgress.progress.playlist.title;
					playlistDescription = restoredProgress.progress.playlist.description;
					publicPlaylist = restoredProgress.progress.playlist.public;
					linkedPlaylistId = restoreCatalogLinkedPlaylistId(restoredProgress.progress);
					playlistCreationPending = restoreCatalogCreationPending(restoredProgress.progress);
					scanTiming = emptyCatalogScanTiming();
					scanMonotonicStartedAt = undefined;
					liveScanDurationMs = 0;
					latestScanSession = undefined;
					dateStamp = createGeneratedPlaylistText(
						data.name,
						data.episodes,
						playlistOrder
					).dateStamp;
					cooldownUntil = restoredProgress.retry.cooldownUntil;
					catalogCooldownReason = 'rate-limited';
					pausedByRateLimit = restoredProgress.retry.pausedByRateLimit;
					updateCooldownRemaining();
					persistenceAvailable = true;
					skipDestroyPersistence = false;
					scanMessage =
						pausedByRateLimit && cooldownRemaining > 0
							? 'Scan paused. Resume will become available when the cooldown ends.'
							: '';
					progressTransferMessage = 'Progress restored from backup.';
				}
			});
			if (replacementSucceeded) {
				await deleteCatalogPlaylistSync(importAlias);
				playlistSyncRecord = undefined;
				forgetCloudCopy(importAlias);
				if (cloudState === 'active') cloudState = cloudCopy ? 'conflict' : 'upload';
			}
		} catch (cause) {
			if (
				shouldApplyCatalogRestoration(
					importAlias,
					importGeneration,
					activeShowAlias,
					showGeneration
				)
			) {
				progressTransferError =
					cause instanceof CatalogBackupValidationError
						? cause.message
						: 'The backup could not be saved. Existing progress was not changed.';
			}
		} finally {
			if (progressReplacementAlias === importAlias) progressReplacementAlias = undefined;
			progressTransferBusy = false;
			if (
				replacementStarted &&
				!replacementSucceeded &&
				shouldApplyCatalogRestoration(
					importAlias,
					importGeneration,
					activeShowAlias,
					showGeneration
				)
			) {
				void persistProgress();
			}
		}
	};

	const resetSavedProgress = async () => {
		if (!restored || progressTransferBusy || scanning) return;
		clearProgressTransferMessage();
		if (!window.confirm('Reset all saved catalogue progress for this show?')) return;
		progressTransferBusy = true;
		const resetAlias = activeShowAlias;
		if (cloudTimer) clearTimeout(cloudTimer);
		cloudTimer = undefined;
		cloudWriter.discardPending();
		await cloudWriter.flush();
		if (cloudState === 'active') cloudState = 'conflict';
		progressReplacementAlias = resetAlias;
		snapshotWriter.discardPending();
		const resetGeneration = showGeneration;
		let resetSucceeded = false;
		try {
			await deleteCatalogProgress(resetAlias);
			resetSucceeded = true;
			if (
				destroyed ||
				!shouldApplyCatalogRestoration(resetAlias, resetGeneration, activeShowAlias, showGeneration)
			) {
				return;
			}
			const defaults = showDefaults(data);
			const resetState = createCatalogResetState(data.episodes, {
				title: defaults.title,
				description: defaults.description
			});
			episodes = resetState.episodes;
			playlistOrder = resetState.playlistOrder;
			playlistTitle = resetState.playlist.title;
			playlistDescription = resetState.playlist.description;
			publicPlaylist = resetState.playlist.public;
			linkedPlaylistId = undefined;
			playlistCreationPending = false;
			playlistSyncRecord = undefined;
			dateStamp = defaults.stamp;
			cooldownUntil = resetState.retry.cooldownUntil;
			cooldownRemaining = 0;
			catalogCooldownReason = 'rate-limited';
			cooldownReason = 'rate-limited';
			pausedByRateLimit = resetState.retry.pausedByRateLimit;
			updateCooldownRemaining();
			automaticRateLimitCount = 0;
			scanTiming = resetState.scanTiming;
			scanMonotonicStartedAt = undefined;
			liveScanDurationMs = 0;
			latestScanSession = undefined;
			scanMessage = '';
			persistenceAvailable = true;
			skipDestroyPersistence = true;
			progressTransferMessage = 'Saved progress reset for this show.';
			forgetCloudCopy(resetAlias);
		} catch {
			if (
				shouldApplyCatalogRestoration(resetAlias, resetGeneration, activeShowAlias, showGeneration)
			) {
				progressTransferError =
					'Saved progress could not be reset. Existing progress was not changed.';
			}
		} finally {
			if (progressReplacementAlias === resetAlias) progressReplacementAlias = undefined;
			progressTransferBusy = false;
			if (
				!resetSucceeded &&
				shouldApplyCatalogRestoration(resetAlias, resetGeneration, activeShowAlias, showGeneration)
			) {
				void persistProgress();
			}
		}
	};

	let rawSelectedTracks: string[] = [];
	let selectedTracks: string[] = [];
	let playlistPreviewKey = '';
	let duplicateCount = 0;
	let summaryCounts = { scanned: 0, pending: 0, failed: 0 };
	let completedCount = 0;
	let failedCount = 0;
	let pendingCount = 0;
	let reviewTrackCount = 0;
	let reviewFilterCounts = getCatalogReviewFilterCounts(episodes);
	let activeReviewCount = 0;
	$: rawSelectedTracks = episodes.flatMap((episode) =>
		episode.tracks
			.filter((track) => !track.dismissed && track.checked && track.selectedMatch)
			.map((track) => track.selectedMatch as string)
	);
	$: selectedTracks = getCatalogExportUris(episodes, playlistOrder);
	$: displayEpisodes = getCatalogDisplayEpisodes(episodes, playlistOrder);
	$: playlistPreviewKey = JSON.stringify(
		episodes.map((episode) => [
			episode.episodeAlias,
			episode.tracks.map((track) => [track.checked, track.selectedMatch, Boolean(track.dismissed)])
		])
	);
	$: duplicateCount = rawSelectedTracks.length - selectedTracks.length;
	$: summaryCounts = getCatalogSummaryCounts(episodes);
	$: completedCount = summaryCounts.scanned;
	$: failedCount = summaryCounts.failed;
	$: pendingCount = summaryCounts.pending;
	$: reviewFilterCounts = getCatalogReviewFilterCounts(episodes);
	$: reviewTrackCount = getCatalogReviewTrackCount(episodes);
	$: activeReviewCount = reviewFilterCounts[reviewFilter];
	$: scanComplete = completedCount === episodes.length;

	const episodeStatus = (episode: EpisodeState) => {
		if (episode.status === 'pending') return 'Waiting';
		if (episode.status === 'scanning') return 'Scanning…';
		if (episode.status === 'done') return `${episode.tracks.length} tracks`;
		if (episode.status === 'rate-limited')
			return cooldownRemaining > 0
				? `Spotify cooldown: ${formatCooldownDuration(cooldownRemaining)} remaining`
				: 'Spotify rate limited';
		return episode.error || 'Could not scan this episode.';
	};

	const downloadReviewCsv = () =>
		downloadCatalogReviewCsv(activeShowName, activeShowAlias, episodes);

	const initializeShow = async (pageData: PageData) => {
		closeCopyComparison();
		if (cloudTimer) clearTimeout(cloudTimer);
		cloudTimer = undefined;
		await cloudWriter.flush();
		const previousShowWasRestored = restored;
		scanController?.abort();
		abortActiveEpisodes();
		activeEpisodeControllers.clear();
		showGeneration += 1;
		const generation = showGeneration;
		if (scanTiming.active) {
			for (const episode of episodes) {
				if (episode.status === 'scanning' || episode.status === 'rate-limited') {
					episode.status = 'pending';
					episode.error = undefined;
				}
			}
			episodes = episodes;
			scanning = false;
			finalizeActiveScanSession('interrupted');
			if (previousShowWasRestored) await persistProgress(true);
		}
		if (destroyed || generation !== showGeneration) return;
		const showAlias = pageData.showAlias;
		activeShowAlias = showAlias;
		activeShowName = pageData.name;
		activeShowCover = pageData.cover;
		skipDestroyPersistence = false;
		clearProgressTransferMessage();
		const defaults = showDefaults(pageData);
		firstEpisode = defaults.first;
		lastEpisode = defaults.last;
		dateStamp = defaults.stamp;
		playlistTitle = defaults.title;
		playlistDescription = defaults.description;
		publicPlaylist = false;
		playlistOrder = 'latest-first';
		linkedPlaylistId = undefined;
		playlistCreationPending = false;
		playlistSyncRecord = undefined;
		reviewFilter = 'all';
		episodes = reconcileEpisodes(pageData.episodes);
		scanning = false;
		scanController = undefined;
		scanMessage = '';
		restored = false;
		cloudState = 'local';
		cloudCopy = null;
		cloudVersion = null;
		persistenceAvailable = true;
		cooldownUntil = 0;
		cooldownRemaining = 0;
		catalogCooldownReason = 'rate-limited';
		cooldownReason = 'rate-limited';
		pausedByRateLimit = false;
		cancelRequested = false;
		automaticRateLimitCount = 0;
		scanTiming = emptyCatalogScanTiming();
		scanMonotonicStartedAt = undefined;
		lastScanCheckpointMonotonic = 0;
		liveScanDurationMs = 0;
		latestScanSession = undefined;
		let generatedMetadataChanged = false;
		let scanTimingChanged = false;
		let localSaved: CatalogProgress | null = null;

		try {
			const [saved, savedPlaylistSync] = await Promise.all([
				loadCatalogProgress(showAlias),
				loadCatalogPlaylistSync(showAlias),
				globalCooldownController.initialize()
			]);
			localSaved = saved;
			if (
				destroyed ||
				!shouldApplyCatalogRestoration(showAlias, generation, activeShowAlias, showGeneration)
			) {
				return;
			}
			episodes = reconcileEpisodesPreservingSaved(pageData.episodes, saved);
			const restoredTiming = restoreCatalogScanTiming(saved?.scanTiming, true);
			scanTiming = restoredTiming.timing;
			scanTimingChanged = restoredTiming.changed;
			refreshScanSessionPresentation();
			const reconciledBounds = getCatalogEpisodeDateBounds(episodes);
			firstEpisode = reconciledBounds.oldest;
			lastEpisode = reconciledBounds.newest;
			if (isCatalogProgressCompatible(saved)) {
				playlistOrder = restoreCatalogPlaylistOrder(saved);
				const currentGenerated = createGeneratedPlaylistText(
					pageData.name,
					episodes,
					playlistOrder
				);
				const restoredText = updateGeneratedPlaylistTextForCatalog(
					saved.playlist,
					pageData.name,
					Object.values(saved.episodes),
					episodes,
					playlistOrder
				);
				dateStamp = currentGenerated.dateStamp;
				playlistTitle = restoredText.title;
				playlistDescription = restoredText.description;
				generatedMetadataChanged =
					restoredText.title !== saved.playlist.title ||
					restoredText.description !== saved.playlist.description;
				publicPlaylist = saved.playlist.public;
				linkedPlaylistId = restoreCatalogLinkedPlaylistId(saved);
				playlistCreationPending = restoreCatalogCreationPending(saved);
			}
			playlistSyncRecord = savedPlaylistSync;
			const retry = restoreCatalogRetryState(saved);
			cooldownUntil = retry.cooldownUntil;
			catalogCooldownReason = 'rate-limited';
			cooldownReason = 'rate-limited';
			pausedByRateLimit = retry.pausedByRateLimit;
			updateCooldownRemaining();
			if (pausedByRateLimit && cooldownRemaining > 0) {
				scanMessage = 'Scan paused. Resume will become available when the cooldown ends.';
			} else if (
				episodes.some(({ status }) => status === 'done') &&
				episodes.some(({ status }) => status !== 'done')
			) {
				scanMessage = 'Saved progress restored. Click Resume scan to continue.';
			}
		} catch {
			if (
				destroyed ||
				!shouldApplyCatalogRestoration(showAlias, generation, activeShowAlias, showGeneration)
			) {
				return;
			}
			persistenceAvailable = false;
			scanMessage = 'Progress cannot be saved in this browser.';
		} finally {
			if (
				!destroyed &&
				shouldApplyCatalogRestoration(showAlias, generation, activeShowAlias, showGeneration)
			) {
				restored = true;
				if (generatedMetadataChanged || scanTimingChanged) void persistProgress();
			}
		}
		if (
			!destroyed &&
			shouldApplyCatalogRestoration(showAlias, generation, activeShowAlias, showGeneration)
		)
			void initializeCloud(localSaved, showAlias, generation);
		return generation;
	};

	onMount(() => {
		mounted = true;
		bridgeConnected = localCloudConnected();
		const handleBridgeConnected = async () => {
			bridgeConnected = true;
			if (!data.user || !cloudSyncAvailable(data.user.id)) return;
			const alias = activeShowAlias;
			const generation = showGeneration;
			await snapshotWriter.flush();
			if (!restored || alias !== activeShowAlias || generation !== showGeneration) return;
			await initializeCloud(await loadCatalogProgress(alias), alias, generation);
		};
		window.addEventListener('nts-cloud-connected', handleBridgeConnected);
		window.addEventListener('focus', refreshCloudProgress);
		document.addEventListener('visibilitychange', refreshCloudProgress);
		cloudRefreshTimer = setInterval(() => void refreshCloudProgress(), 60_000);
		unsubscribeGlobalCooldown = globalCooldownController.subscribe(applyGlobalCooldown);
		void initializeShow(data);
		cooldownTimer = setInterval(() => {
			updatePageTimers();
			if (isLocalCloudBridge() && bridgeConnected && !localCloudConnected()) {
				bridgeConnected = false;
				if (cloudState === 'active') cloudState = 'unavailable';
			}
		}, 1000);
		return () => {
			window.removeEventListener('nts-cloud-connected', handleBridgeConnected);
			window.removeEventListener('focus', refreshCloudProgress);
			document.removeEventListener('visibilitychange', refreshCloudProgress);
		};
	});

	$: if (mounted && data.showAlias !== activeShowAlias) void initializeShow(data);

	onDestroy(() => {
		destroyed = true;
		if (cloudTimer) clearTimeout(cloudTimer);
		showGeneration += 1;
		if (cooldownTimer) clearInterval(cooldownTimer);
		if (cloudRefreshTimer) clearInterval(cloudRefreshTimer);
		unsubscribeGlobalCooldown?.();
		globalCooldownController.destroy();
		for (const episode of episodes) {
			if (episode.status === 'scanning' || episode.status === 'rate-limited') {
				episode.status = 'pending';
				episode.error = undefined;
			}
		}
		scanController?.abort();
		abortActiveEpisodes();
		scanning = false;
		finalizeActiveScanSession('interrupted');
		if (!skipDestroyPersistence) void persistProgress();
	});
</script>

<Panel wide transparent>
	<article class="catalogue-page">
		<header class="catalogue-hero" class:has-artwork={Boolean(data.cover)}>
			<div class="hero-copy">
				<div class="hero-navigation">
					<a class="back-link" href="/"
						><span aria-hidden="true"><Icon icon="arrow-right" /></span>Back to saved catalogues</a
					>
					<p class="catalogue-eyebrow">Full catalogue</p>
				</div>

				<h1 class="font-title">{data.name}</h1>
				<p class="font-base">{data.description}</p>
				<div class="summary font-small-beast">
					<Badge>{episodes.length} episodes</Badge>
					{#if firstEpisode && lastEpisode}
						<Badge>{shortDate(firstEpisode.broadcast)} → {shortDate(lastEpisode.broadcast)}</Badge>
					{/if}
				</div>
			</div>
			{#if data.cover}<div class="hero-artwork">
					<img src={data.cover} alt="" width="800" height="400" />
				</div>{/if}
		</header>
		<section class="catalogue-overview" aria-label="Catalogue scan overview">
			<dl class="catalogue-stats">
				<div>
					<dt>
						<span class="stat-icon scanned" aria-hidden="true"><Icon icon="check-circle" /></span
						>Scanned episodes
					</dt>
					<dd>{restored ? completedCount : '—'}</dd>
				</div>
				<div>
					<dt>
						<span class="stat-icon" class:pending={pendingCount > 0} aria-hidden="true"
							><Icon icon="clock" /></span
						>Pending episodes
					</dt>
					<dd>{restored ? pendingCount : '—'}</dd>
				</div>
				<div>
					<dt>
						<span class="stat-icon" class:failed={failedCount > 0} aria-hidden="true"
							><Icon icon="x-circle" /></span
						>Failed episodes
					</dt>
					<dd>{restored ? failedCount : '—'}</dd>
				</div>
				<div>
					<dt>
						<span class="stat-icon" aria-hidden="true"><Icon icon="music" /></span>Unique selected
						tracks
					</dt>
					<dd>{restored ? selectedTracks.length.toLocaleString() : '—'}</dd>
				</div>
				<div>
					<dt>
						<span class="stat-icon" aria-hidden="true"><Icon icon="copy" /></span>Exact duplicates
						removed
					</dt>
					<dd>{restored ? duplicateCount.toLocaleString() : '—'}</dd>
				</div>
			</dl>
			<div class="overview-content">
				<div class="catalogue-actions">
					{#if !data.user}
						<div class="login-note">
							<p class="font-base">
								Log in first so your review is not lost in a page reload later.
							</p>
							<LoginWithSpotify label="Login with Spotify" />
						</div>
					{:else}
						<div class="scan-controls">
							<Button
								on:click={() => scanCatalog()}
								icon="play"
								loading={scanning}
								disabled={!restored ||
									scanning ||
									cloudState === 'checking' ||
									cloudBusy ||
									progressTransferBusy ||
									scanComplete ||
									cooldownRemaining > 0}
							>
								{scanComplete
									? 'Scan complete'
									: completedCount === 0
										? 'Scan full catalogue'
										: 'Resume scan'}
							</Button>
							{#if scanning}
								<Button variant="outline" icon="stop" on:click={cancelScan}>Cancel scan</Button>
							{/if}
						</div>
					{/if}
					{#if restored}
						<nav class="catalogue-shortcuts" aria-label="Catalogue sections">
							<a href="#catalogue-review"
								><span aria-hidden="true"><Icon icon="list" /></span>Review tracks ({reviewTrackCount})</a
							>
							<a href="#playlist-configuration"
								><span aria-hidden="true"><Icon icon="folder" /></span>Playlist settings</a
							>
							{#if linkedPlaylistId}<a
									href={`https://open.spotify.com/playlist/${linkedPlaylistId}`}
									target="_blank"
									rel="noopener noreferrer"
									><span aria-hidden="true"><Icon icon="spotify" /></span>Open Spotify playlist</a
								>{/if}
						</nav>
					{/if}
				</div>
				<div class="scan-feedback">
					{#if data.user}
						{#if scanning && scanTiming.active}
							<p class="scan-session-line font-small-beast" role="status">
								Current scan: {formatCatalogScanClock(liveScanDurationMs)} · {scanTiming.active
									.processedEpisodes} episodes processed
							</p>
						{/if}
						{#if spotifySessionMetrics}
							<div class="search-metrics" aria-label="Spotify Search usage metrics">
								{#each formatSpotifySessionMetricLines(spotifySessionMetrics) as metricLine}
									<p class="font-small-beast">{metricLine}</p>
								{/each}
								<p class="font-tiny">
									This is usage observed by this app, not Spotify quota remaining.
								</p>
							</div>
						{/if}
					{/if}
					{#if cooldownRemaining > 0}
						<div class="cooldown-notice" aria-label="Spotify cooldown">
							<span class="cooldown-icon" aria-hidden="true"><Icon icon="clock" /></span>
							<div>
								<p class="cooldown-message">
									{formatSpotifyCooldownMessage(cooldownReason, cooldownRemaining)}
								</p>
								{#if cooldownReason === 'quota-exceeded'}
									<p class="cooldown-explanation">
										Spotify does not expose the remaining quota or its numerical limit.
									</p>
								{/if}
							</div>
						</div>
					{/if}
					{#if scanMessage}<p class="font-base">{scanMessage}</p>{/if}
					{#if latestScanSession}
						<div class="scan-session-summary">
							<p class="font-small-beast">
								Last scan: {formatCatalogScanSessionSummary(latestScanSession)}
							</p>
							{#if latestScanSession.longestMatchingRequestMs > 0}
								<p class="font-small-beast">
									Longest matching request (client-observed): {formatCatalogScanDuration(
										latestScanSession.longestMatchingRequestMs
									)}
								</p>
							{/if}
						</div>
					{/if}
				</div>
				<div class="catalogue-state-line">
					<span class:connected={Boolean(linkedPlaylistId)}
						><span aria-hidden="true"><Icon icon="spotify" /></span>{linkedPlaylistId
							? 'Spotify playlist linked'
							: 'No Spotify playlist linked'}</span
					>
					<span
						class:connected={cloudState === 'active'}
						class:attention={cloudState === 'conflict' || cloudState === 'unavailable'}
						><span aria-hidden="true"><Icon icon="cloud" /></span>{cloudState === 'active'
							? 'Cloud progress connected'
							: cloudState === 'checking'
								? 'Checking cloud progress…'
								: cloudState === 'conflict'
									? 'Cloud progress conflict'
									: cloudState === 'unavailable'
										? 'Cloud progress unavailable'
										: 'Progress in this browser'}</span
					>
				</div>

				{#if !persistenceAvailable}
					<p class="font-small-beast">Progress persistence is unavailable.</p>
				{/if}
			</div>
		</section>
		{#if restored}
			<div class="catalogue-workspace">
				<div class="catalogue-main">
					<section
						id="playlist-configuration"
						class="settings surface"
						aria-labelledby="playlist-configuration-heading"
					>
						<div class="configuration-heading">
							<h2 id="playlist-configuration-heading">Playlist configuration</h2>
							<label class="visibility font-base">
								<input
									type="checkbox"
									bind:checked={publicPlaylist}
									on:change={captureAndPersistReview}
								/>
								Make playlist public
							</label>
						</div>

						<label class="font-small-beast">
							Playlist name
							<input
								bind:value={playlistTitle}
								on:input={captureAndPersistReview}
								maxlength="100"
							/>
						</label>
						<label class="font-small-beast">
							Description
							<textarea
								bind:value={playlistDescription}
								on:input={captureAndPersistReview}
								maxlength="300"
								rows="3"></textarea>
						</label>
						<div class="playlist-order-row">
							<label class="font-small-beast">
								Playlist order
								<select
									value={playlistOrder}
									on:change={changePlaylistOrder}
									aria-describedby="playlist-order-help"
								>
									<option value="latest-first">Latest episodes first</option>
									<option value="oldest-first">Oldest episodes first</option>
								</select>
							</label>
							<span id="playlist-order-help" class="playlist-order-help font-tiny">
								<strong
									>This choice controls the episode order here and in the Spotify playlist.</strong
								>
								Tracks within each episode keep their original order.
							</span>
						</div>
					</section>
					<section class="progress-panel surface" aria-labelledby="catalogue-progress-heading">
						<div class="progress-toolbar">
							<h2 id="catalogue-progress-heading">Progress and backups</h2>

							<div class="progress-actions" aria-label="Catalogue progress backup controls">
								<Button
									type="button"
									size="sm"
									variant="outline"
									disabled={progressTransferBusy}
									icon="download"
									on:click={downloadProgress}>Download progress</Button
								>
								<Button
									type="button"
									size="sm"
									variant="outline"
									disabled={progressTransferBusy || scanning}
									icon="history"
									on:click={chooseProgressBackup}>Restore progress</Button
								>
								<input
									bind:this={progressFileInput}
									type="file"
									accept=".json,application/json"
									aria-label="Choose catalogue progress backup JSON file"
									on:change={restoreProgress}
									hidden
								/>
								<Button
									type="button"
									size="sm"
									variant="outline"
									disabled={progressTransferBusy || scanning}
									icon="trash"
									on:click={resetSavedProgress}>Reset saved progress</Button
								>
							</div>
						</div>
						{#if progressTransferMessage}
							<p class="progress-transfer-message font-small-beast" role="status">
								{progressTransferMessage}
							</p>
						{/if}
						{#if progressTransferError}
							<p class="progress-transfer-message font-small-beast" role="alert">
								{progressTransferError}
							</p>
						{/if}
						{#if isLocalCloudBridge() && !bridgeConnected && data.user}
							<div class="cloud-progress font-small-beast">
								<p>Cloud progress is available through your signed-in staging site.</p>
								<Button size="sm" variant="outline" on:click={connectLocalCloud}
									>Connect local Vite to cloud</Button
								>
							</div>
						{/if}
						{#if bridgeConnected && data.user && !cloudSyncAvailable(data.user.id)}
							<p role="alert">
								The local Spotify account differs from the hosted account. Sign in to the same
								account before syncing.
							</p>
						{/if}
						{#if cloudState !== 'local'}
							<div
								class="cloud-progress font-small-beast"
								class:cloud-active={cloudState === 'active'}
								aria-label="Cloud progress"
							>
								{#if cloudState === 'checking'}
									<p role="status">Checking saved cloud progress…</p>
								{:else if cloudState === 'active'}
									<p role="status">Cloud progress connected. Changes also save in this browser.</p>
								{:else if cloudState === 'upload'}
									<p role="status">This show is saved only in this browser.</p>
									<Button
										size="sm"
										variant="outline"
										disabled={cloudBusy || scanning}
										on:click={uploadBrowserCopy}>Save this browser’s progress to cloud</Button
									>
								{:else if cloudState === 'conflict'}
									<p role="alert">
										This browser and the cloud have different progress. Automatic sync is paused.
									</p>
									{#if cloudCopy}
										<p>
											Cloud copy: {getCatalogSummaryCounts(
												Object.values(cloudCopy.progress.episodes)
											).scanned} scanned episodes. This browser: {completedCount} scanned episodes.
										</p>
									{/if}
									<p>Download a progress backup before choosing which copy to keep.</p>
									<Button
										size="sm"
										variant="outline"
										aria-expanded={comparisonOpen}
										disabled={cloudBusy || scanning || progressTransferBusy}
										on:click={toggleCopyComparison}
										>{comparisonOpen ? 'Close comparison' : 'Compare copies'}</Button
									>
									<Button
										size="sm"
										variant="outline"
										disabled={cloudBusy || scanning || comparisonBlocked}
										on:click={() => useCloudCopy()}>Use cloud copy here</Button
									>
									<Button
										size="sm"
										variant="outline"
										disabled={cloudBusy || scanning || comparisonBlocked}
										on:click={uploadBrowserCopy}>Replace cloud with this browser</Button
									>
									{#if comparisonOpen}
										<CatalogCopyComparison
											result={comparisonResult}
											stale={comparisonStale}
											busy={comparisonBusy}
											refreshDisabled={cloudBusy || scanning || progressTransferBusy}
											onRefresh={refreshCopyComparison}
										/>
									{/if}
								{:else}
									<p role="alert">
										Cloud progress is unavailable. This browser still saves progress locally.
									</p>
									<Button
										size="sm"
										variant="outline"
										disabled={cloudBusy || scanning}
										on:click={retryCloud}>Retry cloud connection</Button
									>
								{/if}
							</div>
						{/if}
					</section>

					{#if scanTiming.history.length > 0}
						<details class="scan-history">
							<summary class="font-small-beast">Scan history ({scanTiming.history.length})</summary>
							<ol>
								{#each scanTiming.history as session (session.id)}
									<li>
										<p class="font-small-beast">
											<strong>{formatScanStartedAt(session.startedAt)}</strong> · {formatCatalogScanDuration(
												session.activeDurationMs
											)} · {catalogScanOutcomeLabel(session.outcome)}
										</p>
										<p class="font-tiny">
											{session.processedEpisodes} processed · {session.successfulEpisodes} successful
											·
											{session.failedEpisodes} failed
										</p>
										{#if session.longestMatchingRequestMs > 0}
											<p class="font-tiny">
												Longest matching request: {formatCatalogScanDuration(
													session.longestMatchingRequestMs
												)}
											</p>
										{/if}
									</li>
								{/each}
							</ol>
							<p class="font-tiny">
								Matching-request durations are observed by this browser and are not guaranteed
								server execution times.
							</p>
						</details>
					{/if}
				</div>
				<aside class="catalogue-automation" aria-label="Catalogue automation">
					<CatalogSchedule
						showAlias={activeShowAlias}
						cloudConnected={cloudState === 'active'}
						{scanning}
					/>
					<CatalogPlaylistAutomation
						showAlias={activeShowAlias}
						cloudConnected={cloudState === 'active'}
						{scanning}
					/>
				</aside>
			</div>
		{/if}

		{#if restored}
			<section
				id="catalogue-review"
				class="review-filters"
				aria-labelledby="catalogue-review-heading"
			>
				<h2 id="catalogue-review-heading" class="font-base">Review tracks</h2>
				<div class="review-filter-buttons" aria-label="Catalogue track review filters">
					{#each reviewFilters as filter}
						<Button
							type="button"
							size="sm"
							variant={reviewFilter === filter.value ? 'solid' : 'outline'}
							aria-pressed={reviewFilter === filter.value}
							on:click={() => (reviewFilter = filter.value)}
						>
							{filter.label} ({reviewFilterCounts[filter.value]})
						</Button>
					{/each}
					<Button
						type="button"
						size="sm"
						variant="outline"
						disabled={reviewTrackCount === 0}
						icon="download"
						on:click={downloadReviewCsv}
					>
						Download review CSV ({reviewTrackCount})
					</Button>
				</div>
				<p class="font-small-beast">
					Primary results used artist and title. Fallback results used title only and need more
					caution.
				</p>
				<p class="font-small-beast">
					Dismiss a track to hide it from normal review and exclude it from the playlist. Your
					decision is saved with progress; restore it from Dismissed.
				</p>
			</section>
			{#if activeReviewCount === 0}
				<p class="review-empty font-small-beast" role="status">
					No completed tracks match this review filter.
				</p>
			{/if}
		{/if}

		<div class="episodes">
			{#each displayEpisodes as { episode, index: episodeIndex } (episode.episodeAlias)}
				{#if shouldShowCatalogEpisodeForReview(episode, reviewFilter)}
					<section class="episode">
						<div class="episode-heading">
							<div>
								<p class="font-tiny">Episode {episodeIndex + 1} · {shortDate(episode.broadcast)}</p>
								<h2 class="font-base">{episode.name}</h2>
							</div>
							<p class="font-small-beast">{episodeStatus(episode)}</p>
						</div>

						{#if episode.status === 'error' && !scanning}
							<div class="retry">
								<Button
									size="sm"
									variant="outline"
									disabled={cooldownRemaining > 0}
									on:click={() => scanCatalog([episodeIndex])}>Retry</Button
								>
							</div>
						{/if}

						{#if episode.status === 'done' || reviewFilter === 'dismissed'}
							<div class="tracks">
								{#each getCatalogEpisodeReviewTracks(episode, reviewFilter) as track}
									<Track
										bind:checked={track.checked}
										bind:selectedMatch={track.selectedMatch}
										bind:dismissed={track.dismissed}
										dismissible
										on:reviewchange={captureAndPersistTrackReview}
										original={{ artist: track.artist, title: track.title }}
										matches={track.matches}
										partMismatchReason={getTrackPartMismatchWarning(track)?.reason ?? ''}
									/>
								{/each}
							</div>
						{:else if episode.tracks.length > 0}
							<div class="tracks">
								{#each episode.tracks.filter((track) => !track.dismissed) as track}
									<Track
										bind:checked={track.checked}
										bind:selectedMatch={track.selectedMatch}
										bind:dismissed={track.dismissed}
										dismissible
										on:reviewchange={captureAndPersistTrackReview}
										original={{ artist: track.artist, title: track.title }}
										matches={track.matches}
										partMismatchReason={getTrackPartMismatchWarning(track)?.reason ?? ''}
									/>
								{/each}
							</div>
						{/if}
					</section>
				{/if}
			{/each}
		</div>
	</article>

	{#key activeShowAlias}
		<ImportToSpotify
			catalogueMode
			disabledReason={cloudState === 'conflict'
				? 'Spotify sync is paused because this browser and the cloud have different catalogue progress.'
				: cloudBusy || cloudState === 'checking'
					? 'Checking the latest cloud progress before updating Spotify.'
					: ''}
			disabledReasonLink={cloudState === 'conflict' ? '#catalogue-progress-heading' : ''}
			disabled={!scanComplete ||
				scanning ||
				cloudBusy ||
				cloudState === 'checking' ||
				cloudState === 'conflict'}
			comparisonDisabled={scanning || !restored || cloudBusy || cloudState === 'checking'}
			creationPending={playlistCreationPending}
			showAlias={activeShowAlias}
			syncRecord={playlistSyncRecord}
			onSyncRecordChange={(record) => {
				localProgressRevision += 1;
				if (!record || record.catalogueAlias === activeShowAlias) playlistSyncRecord = record;
			}}
			prepareCatalogueCreation={preparePlaylistCreation}
			persistCatalogueLink={persistLinkedPlaylist}
			persistExistingCatalogueLink={persistExistingPlaylist}
			clearCatalogueCreationPending={clearPlaylistCreationPending}
			forgetCatalogueLink={forgetPlaylist}
			data={{
				title: playlistTitle,
				description: playlistDescription,
				date: dateStamp,
				cover: data.cover,
				tracks: selectedTracks,
				public: publicPlaylist,
				linkedPlaylistId,
				previewKey: playlistPreviewKey
			}}
		/>
	{/key}
</Panel>

<style lang="postcss">
	.catalogue-page {
		display: flex;
		flex-direction: column;
		gap: 16px;
		padding-bottom: 120px;
		font-size: 14px;
		line-height: 1.5;
		letter-spacing: 0;
		text-transform: none;
	}
	.catalogue-hero,
	.catalogue-overview,
	.surface,
	.scan-history,
	.review-filters,
	.review-empty,
	.episode {
		min-width: 0;
		border: 1px solid #d8d8cc;
		border-radius: 12px;
		background: #fff;
		box-shadow: 0 6px 24px rgb(0 0 0 / 12%);
	}
	.catalogue-hero {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		overflow: hidden;
		background: rgb(255 255 255 / 94%);
		backdrop-filter: blur(8px);
		@media (--lg) {
			&.has-artwork {
				grid-template-columns: minmax(0, 0.9fr) minmax(0, 1.1fr);
			}
		}
	}
	.hero-copy {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 10px;
		padding: 20px;
	}
	.hero-copy h1 {
		font-size: clamp(28px, 2.3vw, 38px);
		line-height: 1.15;
		overflow-wrap: anywhere;
	}
	.hero-copy > p:not(.catalogue-eyebrow) {
		max-width: 70ch;
	}
	.hero-navigation {
		display: flex;
		align-items: center;
		justify-content: space-between;
		flex-wrap: wrap;
		gap: 8px 24px;
		width: 100%;
	}
	.back-link {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		min-height: 32px;
		font-size: 13px;
		font-weight: 600;
		text-decoration: none;
		color: #505b52;
	}
	.back-link span {
		display: inline-flex;
		transform: rotate(180deg);
	}
	.back-link:hover {
		text-decoration: underline;
	}
	.catalogue-eyebrow {
		color: #687163;
		font-size: 12px;
		font-weight: 600;
	}
	.hero-artwork {
		position: relative;
		height: 180px;
		overflow: hidden;
		@media (--lg) {
			height: auto;
			min-height: 190px;
		}
	}
	.hero-artwork img {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
	.catalogue-overview,
	.surface,
	.scan-history,
	.review-filters {
		padding: 16px;
	}
	.catalogue-overview {
		padding: 12px;
	}
	.catalogue-stats {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 8px;
		@media (--lg) {
			grid-template-columns: repeat(5, minmax(0, 1fr));
		}
	}
	.catalogue-stats > div {
		position: relative;
		display: flex;
		flex-direction: column;
		min-width: 0;
		padding: 10px 12px 10px 50px;
		border: 1px solid #e5e8df;
		border-radius: 9px;
		background: #fafbf8;
	}
	.catalogue-stats dt {
		order: 1;
		color: #687163;
		font-size: 12px;
	}
	.catalogue-stats dd {
		order: -1;
		font-size: 26px;
		font-weight: 700;
		line-height: 1.2;
	}
	.stat-icon {
		position: absolute;
		left: 12px;
		top: 50%;
		transform: translateY(-50%);
		display: inline-flex;
		width: 26px;
		height: 26px;
		flex-shrink: 0;
		color: #5c665c;
	}
	.stat-icon :global(svg) {
		width: 100%;
		height: 100%;
	}
	.scanned {
		color: #28603a;
	}
	.pending {
		color: #996615;
	}
	.failed {
		color: #963f36;
	}
	.overview-content {
		display: flex;
		flex-direction: column;
		gap: 10px;
		margin-top: 10px;
	}
	.catalogue-actions {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 8px;
	}
	.scan-feedback {
		display: grid;
		gap: 6px;
	}
	.scan-feedback:empty {
		display: none;
	}
	.scan-feedback > p,
	.scan-feedback .search-metrics p {
		font-size: 13px;
		line-height: 1.4;
		letter-spacing: 0;
		text-transform: none;
		margin: 0;
	}
	.cooldown-notice {
		display: flex;
		align-items: flex-start;
		gap: 12px;
		padding: 12px 16px;
		border: 1px solid #d6ac54;
		border-left-width: 4px;
		border-radius: 8px;
		background: #fff4d8;
		color: #633f09;
	}
	.cooldown-notice > div {
		min-width: 0;
	}
	.cooldown-icon {
		display: inline-flex;
		flex-shrink: 0;
		padding-top: 2px;
	}
	.cooldown-icon :global(svg) {
		width: 24px;
		height: 24px;
	}
	.cooldown-message {
		font-size: 18px;
		font-weight: 700;
		line-height: 1.4;
		overflow-wrap: anywhere;
	}
	.cooldown-explanation {
		margin-top: 4px;
		font-size: 14px;
		line-height: 1.4;
	}
	.summary,
	.scan-controls,
	.login-note,
	.visibility,
	.progress-actions,
	.catalogue-shortcuts,
	.catalogue-state-line {
		display: flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
	}
	.scan-controls {
		flex: 1 1 180px;
		min-width: 0;
	}
	.scan-controls :global(button) {
		flex: 1 1 auto;
	}
	.catalogue-shortcuts {
		flex: 3 1 480px;
		min-width: 0;
	}
	.catalogue-shortcuts a {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		min-height: 44px;
		padding: 9px 12px;
		border: 1px solid #c6c9c0;
		border-radius: 7px;
		font-weight: 600;
		text-decoration: none;
		justify-content: center;
		flex: 1 1 160px;
	}
	.catalogue-shortcuts a:hover {
		background: #f0f2ec;
	}
	.catalogue-shortcuts span,
	.catalogue-state-line span > span {
		display: inline-flex;
		flex-shrink: 0;
	}
	.catalogue-state-line {
		padding-top: 12px;
		border-top: 1px solid #e5e8df;
		gap: 12px 32px;
		color: #687163;
		font-size: 18px;
		font-weight: 600;
		line-height: 1.4;
	}
	.catalogue-state-line > span {
		display: inline-flex;
		align-items: center;
		gap: 12px;
		min-height: 40px;
	}
	.catalogue-state-line span > span {
		align-items: center;
		justify-content: center;
		width: 32px;
		height: 32px;
	}
	.catalogue-state-line :global(svg) {
		width: 32px;
		height: 32px;
	}
	.catalogue-state-line .connected {
		color: #28603a;
	}
	.catalogue-state-line .attention {
		color: #963f36;
	}
	.catalogue-workspace {
		display: grid;
		gap: 16px;
		grid-template-columns: minmax(0, 1fr);
		@media (--lg) {
			grid-template-columns: minmax(0, 2fr) minmax(340px, 1fr);
			align-items: start;
		}
	}
	.catalogue-main,
	.catalogue-automation {
		display: flex;
		flex-direction: column;
		gap: 14px;
		min-width: 0;
	}
	.catalogue-automation :global(.settings-card) {
		margin-top: 0;
		padding: 16px;
	}
	.catalogue-automation :global(.settings-actions),
	.catalogue-automation :global(.settings-field),
	.catalogue-automation :global(.settings-summary),
	.catalogue-automation :global(.settings-note) {
		margin-top: 8px;
	}
	.catalogue-automation :global(.settings-summary:not(.two-column) > div) {
		display: flex;
		align-items: center;
		justify-content: space-between;
		flex-wrap: wrap;
		gap: 4px 12px;
	}
	.catalogue-automation :global(.settings-details) {
		margin-top: 10px;
		padding-top: 8px;
	}
	.settings,
	.progress-panel {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.configuration-heading,
	.progress-toolbar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		flex-wrap: wrap;
		gap: 8px 16px;
	}
	.playlist-order-row {
		display: grid;
		align-items: end;
		gap: 8px 16px;
		@media (--md) {
			grid-template-columns: minmax(220px, 0.8fr) minmax(0, 1.2fr);
		}
	}
	.surface h2,
	.review-filters h2 {
		font-size: 20px;
		line-height: 1.25;
		font-weight: 700;
	}
	.settings label:not(.visibility) {
		display: flex;
		flex-direction: column;
		gap: 6px;
		font-size: 13px;
		line-height: 1.5;
		letter-spacing: 0;
		text-transform: none;
	}
	.settings textarea,
	.settings label:not(.visibility) input,
	.settings select {
		width: 100%;
		min-width: 0;
		min-height: 44px;
		padding: 10px 12px;
		border: 1px solid #c6c9c0;
		border-radius: 7px;
		background: #fff;
		color: #20211f;
		font: inherit;
		resize: vertical;
	}
	.visibility {
		min-height: 44px;
		font-size: 14px;
		line-height: 1.5;
		letter-spacing: 0;
		text-transform: none;
	}
	.visibility input {
		width: 18px;
		height: 18px;
	}
	.playlist-order-help {
		color: #687163;
		line-height: 1.5;
		margin-top: 4px;
		text-transform: none;
	}
	.cloud-progress {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 10px;
		padding: 14px;
		border: 1px solid #e5e8df;
		border-radius: 8px;
		background: #fafbf8;
	}
	.cloud-progress.cloud-active {
		padding: 0;
		border: 0;
		background: none;
		color: #687163;
	}
	.cloud-progress,
	.progress-transfer-message,
	.progress-panel > p {
		font-size: 13px;
		line-height: 1.5;
		letter-spacing: 0;
		text-transform: none;
	}
	.progress-transfer-message {
		margin: 0;
	}
	.scan-controls :global(button),
	.progress-actions :global(button),
	.cloud-progress :global(button),
	.review-filter-buttons :global(button) {
		max-width: 100%;
		min-height: 44px;
		height: auto;
		padding: 8px 12px;
		border-radius: 7px;
		font-size: 14px;
		font-weight: 600;
		line-height: 1.5;
		letter-spacing: 0;
		text-transform: none;
		white-space: normal;
	}
	.cloud-progress :global(button > span),
	.progress-actions :global(button > span) {
		min-width: 0;
		max-width: 100%;
	}
	.search-metrics {
		display: grid;
		gap: 4px;
	}
	.search-metrics p,
	.scan-session-line,
	.scan-session-summary p,
	.scan-history p {
		margin: 0;
	}
	.scan-session-summary {
		display: flex;
		flex-wrap: wrap;
		gap: 4px 16px;
	}
	.scan-session-summary :global(.font-small-beast),
	.scan-session-line,
	.scan-history :global(.font-small-beast) {
		font-size: 13px;
		letter-spacing: 0;
		text-transform: none;
	}
	.scan-history summary {
		cursor: pointer;
		width: fit-content;
		font-weight: 700;
	}
	.scan-history ol {
		display: grid;
		gap: 10px;
		margin: 10px 0;
		padding-left: 24px;
	}
	.scan-history li {
		padding-left: 4px;
	}
	.review-filters {
		display: flex;
		flex-direction: column;
		gap: 12px;
		scroll-margin-top: 16px;
	}
	.review-filter-buttons {
		display: flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
	}
	.review-empty {
		padding: 16px 24px;
	}
	.episodes {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 24px;
		align-items: start;
		@media (min-width: 1400px) {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}
	.episode {
		overflow: hidden;
	}
	.episode-heading {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 16px;
		padding: 16px 24px;
		background: #f3f5ef;
		border-bottom: 1px solid #e5e8df;
	}
	.episode-heading > div {
		min-width: 0;
	}
	.episode-heading h2 {
		overflow-wrap: anywhere;
		font-size: 16px;
		line-height: 1.4;
		letter-spacing: 0;
		text-transform: none;
	}
	.episode-heading p:first-child {
		color: #687163;
		margin-bottom: 4px;
	}
	.tracks {
		counter-reset: track;
	}
	.retry {
		padding: 12px 24px;
	}
	.settings input:focus-visible,
	.settings select:focus-visible,
	.settings textarea:focus-visible,
	.back-link:focus-visible,
	.catalogue-shortcuts a:focus-visible,
	.scan-history summary:focus-visible {
		outline: 3px solid #588071;
		outline-offset: 3px;
	}
	#playlist-configuration {
		scroll-margin-top: 16px;
	}
</style>
