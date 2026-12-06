import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
vi.mock('$env/dynamic/private', () => ({
	env: {
		NTS_FIRESTORE_PROJECT: 'test-project-123',
		NTS_CATALOG_SCHEDULES: '1',
		NTS_PLAYLIST_AUTH_KEY: 'a'.repeat(64),
		SPOTIFY_CLIENT_ID: 'dummy',
		SPOTIFY_CLIENT_SECRET: 'dummy'
	}
}));
vi.mock('./hosted-access.server', () => ({
	hostedConfiguration: () => ({
		userId: 'owner',
		origin: 'https://nts2spotify.vincentvanderveken.com'
	}),
	hasHostedSession: () => true
}));
vi.mock('./auth.server', () => ({
	getAccessToken: async () => 'dummy-access',
	rotateAccessToken: vi.fn(async () => ({ accessToken: 'dummy-access', expiresIn: 3600 }))
}));
import { fakeFirestore } from '../test-helpers/firestore';
import { ScheduleStore } from './catalog-schedule-store.server';
import {
	AutomaticPlaylistService,
	publicAutomaticPlaylistState
} from './catalog-playlist-automation.server';
import {
	PlaylistAuthorization,
	BackgroundAuthorizationError
} from './playlist-authorization.server';
import { automaticPlaylistTarget } from './catalog-playlist-automation';
import { POST } from '../../routes/api/spotify/playlist/+server';
import { getSpotifySessionMetrics } from './spotify.server';
import { loadCloudProgress, saveCloudProgress } from './catalog-cloud.server';
import { runScheduledScan } from './catalog-schedule-worker.server';
import {
	runPlaylistSyncBatches,
	fingerprintPlaylistSyncTarget,
	type CatalogPlaylistSyncRecord
} from './playlist-sync.client';
import type { CatalogProgress, EpisodeState, ReviewTrack } from './catalog-scan';

const playlistId = 'ABCDEFGHIJKLMNOPQRSTUV';
const uri = (n: number) => `spotify:track:${String(n).padStart(22, '0')}`;
const track = (n: number, checked = true, confident = true): ReviewTrack => ({
	artist: 'Fixture',
	title: `Track ${n}`,
	matches: [
		{
			artist: 'Fixture',
			title: `Track ${n}`,
			uri: uri(n),
			href: `https://open.spotify.com/track/${String(n).padStart(22, '0')}`
		}
	],
	checked,
	confident,
	fallback: false,
	selectedMatch: uri(n)
});
const episode = (n: number, tracks: ReviewTrack[]): EpisodeState => ({
	episodeAlias: `episode-${n}`,
	name: `Episode ${n}`,
	broadcast: new Date(Date.UTC(2026, 0, n)).toISOString(),
	cover: '',
	genres: [],
	status: 'done',
	tracks
});
async function fixture(initialTracks = [1]) {
	const fs = fakeFirestore();
	let clock = Date.now();
	const now = () => clock;
	let version = 'v1';
	let progress: CatalogProgress = {
		schemaVersion: 2,
		matcherVersion: 1,
		showAlias: 'dimension-door',
		updatedAt: clock,
		episodes: {
			'episode-1': episode(
				1,
				initialTracks.map((n) => track(n))
			)
		},
		playlist: {
			title: 'Fixture playlist',
			description: 'Fixture',
			public: false,
			order: 'latest-first',
			linkedPlaylistId: playlistId
		}
	};
	let items = initialTracks.map(uri);
	let snapshot = 'initial';
	let sequence = 0;
	let stale = 0;
	let override: ((url: string, init?: RequestInit) => Response | undefined) | undefined;
	const requests: { url: string; method: string; body?: unknown }[] = [];
	const request: typeof fetch = async (input, init) => {
		const url = String(input);
		if (!url.startsWith('https://api.spotify.com')) return fs.request(input, init);
		requests.push({
			url,
			method: init?.method ?? 'GET',
			...(init?.body ? { body: JSON.parse(String(init.body)) } : {})
		});
		const injected = override?.(url, init);
		if (injected) return injected;
		if (url.endsWith('/me')) return Response.json({ id: 'owner' });
		if (url.includes('/items?')) {
			const offset = Number(new URL(url).searchParams.get('offset'));
			return Response.json({
				total: items.length,
				items: items.slice(offset, offset + 100).map((uri) => ({ item: { type: 'track', uri } }))
			});
		}
		if (url.endsWith('/items')) {
			const body = JSON.parse(String(init?.body));
			items = init?.method === 'PUT' ? body.uris : [...items, ...body.uris];
			snapshot = `snapshot-${++sequence}`;
			return Response.json({ snapshot_id: snapshot });
		}
		if (init?.method === 'PUT') return new Response(null, { status: 200 });
		const observed = stale > 0 ? (stale--, 'old-snapshot') : snapshot;
		return Response.json({
			id: playlistId,
			owner: { id: 'owner' },
			snapshot_id: observed,
			name: progress.playlist.title,
			description: progress.playlist.description,
			public: progress.playlist.public
		});
	};
	const store = new ScheduleStore(request);
	const auth = new PlaylistAuthorization(store, request);
	await auth.connect('dummy-access', 'dummy-refresh');
	const load = async () => ({ progress: structuredClone(progress), version });
	const service = new AutomaticPlaylistService(
		store,
		request,
		auth,
		now,
		load,
		async () => {},
		async () => version
	);
	const signal = new AbortController().signal;
	return {
		fs,
		request,
		requests,
		store,
		auth,
		service,
		signal,
		now,
		get progress() {
			return progress;
		},
		async enable() {
			await service.configure('dimension-door', true, true, signal);
			requests.length = 0;
		},
		change(tracks: ReviewTrack[] = [track(2), track(1), track(3, false, false)]) {
			progress = {
				...progress,
				episodes: { ...progress.episodes, 'episode-2': episode(2, tracks) }
			};
			version += 'x';
		},
		advance(ms: number) {
			clock += ms;
			vi.spyOn(Date, 'now').mockImplementation(now);
		},
		setStale(n: number) {
			stale = n;
		},
		setOverride(fn: typeof override) {
			override = fn;
		},
		external() {
			items.push(uri(99));
			snapshot = 'external';
		},
		get items() {
			return items;
		},
		state: async () => (await service.get('dimension-door'))!.value,
		writes: () => requests.filter((r) => r.method !== 'GET')
	};
}
afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('add only missing Spotify tracks', () => {
	const key = 'owned-' + createHash('sha256').update(playlistId).digest('hex');
	const register = (f: Awaited<ReturnType<typeof fixture>>, uncertain = false) =>
		f.store.putAutomation(key, { appCreated: true, manualUntil: 0, uncertain }, null);
	const post = (f: Awaited<ReturnType<typeof fixture>>, body: unknown, request = f.request) =>
		POST({
			fetch: request,
			request: new Request('https://nts2spotify.vincentvanderveken.com/api/spotify/playlist', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body)
			})
		} as never);
	const plan = async (f: Awaited<ReturnType<typeof fixture>>, tracks: string[]) => {
		const target = {
			name: 'Keep the Spotify title instead',
			description: 'Do not write this description',
			public: true,
			tracks
		};
		const preview = await (await post(f, { operation: 'preview', playlistId, ...target })).json();
		return {
			operation: 'add-missing',
			playlistId,
			previewFingerprint: preview.previewFingerprint,
			...target
		};
	};
	const finishRecovery = async (
		f: Awaited<ReturnType<typeof fixture>>,
		body: Awaited<ReturnType<typeof plan>>,
		initialCount: number,
		request = f.request
	) => {
		let position = initialCount;
		while (position < body.tracks.length) {
			const response = await post(f, body, request);
			expect(response.status).toBe(200);
			const result = await response.json();
			const added = Math.min(100, body.tracks.length - position);
			position += added;
			expect(result).toMatchObject({
				mode: 'missing-added',
				playlistId,
				added,
				totalTrackCount: position
			});
			if (position < body.tracks.length)
				expect(result.nextPreviewFingerprint).toMatch(/^[a-f0-9]{64}$/);
			body = { ...body, previewFingerprint: result.nextPreviewFingerprint };
		}
	};
	it('recovers 2,845 tracks on the original playlist without replacing the 200 entries or writing metadata', async () => {
		const existing = Array.from({ length: 200 }, (_, i) => 200 - i);
		const f = await fixture(existing);
		await register(f);
		const selected = Array.from({ length: 2845 }, (_, i) => uri(i + 1));
		await finishRecovery(f, await plan(f, selected), 200);
		expect(f.writes()).toHaveLength(27);
		expect(
			f
				.writes()
				.every(({ method, url }) => method === 'POST' && url.endsWith(`/${playlistId}/items`))
		).toBe(true);
		expect(f.items).toEqual([...existing.map(uri), ...selected.slice(200)]);
	});
	it('finishes from 400 tracks when the acknowledged version differs from the stable read after every append', async () => {
		const existing = Array.from({ length: 400 }, (_, i) => 400 - i);
		const f = await fixture(existing);
		await register(f);
		const selected = Array.from({ length: 2845 }, (_, i) => uri(i + 1));
		const body = await plan(f, selected);
		const request: typeof fetch = async (input, init) => {
			const response = await f.request(input, init);
			if (!String(input).endsWith('/items') || init?.method !== 'POST') return response;
			const acknowledged = await response.json();
			return Response.json({ snapshot_id: `acknowledged-${acknowledged.snapshot_id}` });
		};
		await finishRecovery(f, body, 400, request);
		expect(f.writes()).toHaveLength(25);
		expect(f.items).toEqual([...existing.map(uri), ...selected.slice(400)]);
	});
	it('does not send the next batch until the acknowledged contents are visible', async () => {
		const f = await fixture([1, 2]);
		await register(f);
		const selected = Array.from({ length: 123 }, (_, i) => uri(i + 1));
		const body = await plan(f, selected);
		let oldMetadataReads = 0;
		let observedCurrentVersion = false;
		const request: typeof fetch = async (input, init) => {
			const url = String(input);
			const firstBatchSent = f.writes().length === 1;
			if (firstBatchSent && url.endsWith('/items') && init?.method === 'POST')
				expect(observedCurrentVersion).toBe(true);
			const response = await f.request(input, init);
			if (firstBatchSent && url.includes('snapshot_id,name,description,public')) {
				oldMetadataReads += 1;
				if (oldMetadataReads <= 2)
					return Response.json({ ...(await response.json()), snapshot_id: 'initial' });
				observedCurrentVersion = true;
			}
			if (firstBatchSent && oldMetadataReads === 1 && url.includes('/items?'))
				return Response.json({
					total: 2,
					items: [uri(1), uri(2)].map((uri) => ({ item: { type: 'track', uri } }))
				});
			return response;
		};
		await finishRecovery(f, body, 2, request);
		expect(oldMetadataReads).toBeGreaterThanOrEqual(3);
		expect(f.items).toEqual(selected);
	});
	it('does not adopt a settled version with a different order even when the count matches', async () => {
		const f = await fixture([1, 2]);
		await register(f);
		const selected = Array.from({ length: 240 }, (_, i) => uri(i + 1));
		const body = await plan(f, selected);
		const request: typeof fetch = async (input, init) => {
			const response = await f.request(input, init);
			if (!String(input).endsWith('/items') || init?.method !== 'POST') return response;
			[f.items[0], f.items[1]] = [f.items[1], f.items[0]];
			return Response.json({ snapshot_id: 'different-acknowledged-version' });
		};
		const response = await post(f, body, request);
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: 'playlist_changed_since_sync' });
		expect(f.writes()).toHaveLength(1);
		expect(f.items).toEqual([uri(2), uri(1), ...selected.slice(2, 102)]);
	});
	it('blocks recovery before reaching Spotify when the server still has an uncertain write', async () => {
		const f = await fixture();
		await register(f, true);
		const body = await plan(f, [uri(1), uri(2)]);
		f.requests.length = 0;
		const response = await post(f, body);
		expect(await response.json()).toEqual({ error: 'playlist_recovery_blocked' });
		expect(response.status).toBe(409);
		expect(f.requests).toEqual([]);
	});
	it('rejects an edit after approval and also rejects a new preview with tracks outside the selection', async () => {
		const f = await fixture();
		await register(f);
		const body = await plan(f, [uri(1), uri(2)]);
		f.external();
		const stale = await post(f, body);
		expect(await stale.json()).toEqual({ error: 'playlist_changed_since_preview' });
		const outside = await post(f, await plan(f, [uri(1), uri(2)]));
		expect(await outside.json()).toEqual({ error: 'playlist_recovery_selection_mismatch' });
		expect(f.writes()).toEqual([]);
		expect(f.items).toEqual([uri(1), uri(99)]);
	});
	it('retains the original tracks and fences further attempts after an unacknowledged append', async () => {
		const f = await fixture();
		await register(f);
		const selected = Array.from({ length: 258 }, (_, i) => uri(i + 1));
		const body = await plan(f, selected);
		const first = await post(f, body);
		expect(first.status).toBe(200);
		f.setOverride((url, init) =>
			url.endsWith('/items') && init?.method === 'POST'
				? new Response(null, { status: 503 })
				: undefined
		);
		const response = await post(f, {
			...body,
			previewFingerprint: (await first.json()).nextPreviewFingerprint
		});
		expect(response.status).toBe(503);
		expect(f.items).toEqual(selected.slice(0, 101));
		const retry = await post(f, await plan(f, selected));
		expect(await retry.json()).toEqual({ error: 'playlist_recovery_blocked' });
		expect(f.writes()).toHaveLength(2);
	});
	it('requires explicit approval to resume a legacy 200/1,041 playlist, then appends nine verified batches', async () => {
		const existing = Array.from({ length: 200 }, (_, i) => 200 - i);
		const f = await fixture(existing);
		await f.enable();
		await f.service.configure('dimension-door', false, false, f.signal);
		const selected = Array.from({ length: 1041 }, (_, i) => uri(i + 1));
		const body = await plan(f, selected);
		const registry = [...f.fs.documents.values()].find((doc) => doc.name.endsWith(key))!;
		await f.store.putAutomation(
			key,
			{
				appCreated: true,
				automaticShow: 'dimension-door',
				uncertain: true,
				manualUntil: Date.now() + 300_000,
				target: {
					name: body.name,
					description: body.description,
					public: body.public,
					tracks: body.tracks
				}
			},
			registry.updateTime
		);
		expect((await (await post(f, { ...body, confirmLegacyRecovery: true })).json()).error).toBe(
			'playlist_recovery_blocked'
		);
		f.advance(601_000);
		expect((await (await post(f, body)).json()).error).toBe('playlist_recovery_legacy_review');
		const changed = await plan(f, [...selected, uri(1042)]);
		expect((await (await post(f, { ...changed, confirmLegacyRecovery: true })).json()).error).toBe(
			'playlist_recovery_blocked'
		);
		expect(f.writes()).toHaveLength(0);
		const first = await post(f, { ...body, confirmLegacyRecovery: true });
		expect(first.status).toBe(200);
		expect(f.writes()).toHaveLength(1);
		await finishRecovery(
			f,
			{ ...body, previewFingerprint: (await first.json()).nextPreviewFingerprint },
			300
		);
		expect(f.writes()).toHaveLength(9);
		expect(f.items).toEqual([...existing.map(uri), ...selected.slice(200)]);
		expect((await f.state()).enabled).toBe(false);
	});
	it('resumes only after the exact journaled append is visible following a lost response', async () => {
		const f = await fixture();
		await register(f);
		const selected = Array.from({ length: 242 }, (_, i) => uri(i + 1));
		let lost = false;
		const request: typeof fetch = async (input, init) => {
			const response = await f.request(input, init);
			if (!lost && String(input).endsWith('/items') && init?.method === 'POST') {
				lost = true;
				return new Response(null, { status: 503 });
			}
			return response;
		};
		const first = await post(f, await plan(f, selected), request);
		expect(first.status).toBe(503);
		expect(f.items).toEqual(selected.slice(0, 101));
		expect(f.writes()).toHaveLength(1);
		await finishRecovery(f, await plan(f, selected), 101);
		expect(f.writes()).toHaveLength(3);
		expect(f.items).toEqual(selected);
	});
});
describe('opt-in automatic linked playlist updates', () => {
	it('spans scheduled matching, real cloud persistence and the shared Spotify endpoint', async () => {
		const f = await fixture();
		await f.enable();
		f.change([]);
		f.progress.episodes['episode-2'].status = 'pending';
		await saveCloudProgress('dimension-door', f.progress, null, f.request);
		await f.store.putSchedule(
			{
				showAlias: 'dimension-door',
				enabled: true,
				frequency: 'fortnightly',
				nextRunAt: Date.now(),
				nextCheckAt: Date.now() + 86400_000,
				updatedAt: Date.now(),
				lastRunAt: 0,
				lastStatus: 'waiting',
				lastScanned: 0,
				lastSearches: 0
			},
			null
		);
		const playlists = new AutomaticPlaylistService(
			f.store,
			f.request,
			f.auth,
			Date.now,
			(show) => loadCloudProgress(show, f.request),
			async () => {}
		);
		const result = await runScheduledScan({
			store: f.store,
			load: (show) => loadCloudProgress(show, f.request),
			save: (show, p, v) => saveCloudProgress(show, p, v, f.request),
			catalog: async () => {
				throw new Error('Discovery not due');
			},
			match: async () => [track(2), track(3, false, false)],
			searchCount: () => 0,
			now: Date.now,
			signal: f.signal,
			afterBatch: async (show, signal) => {
				await playlists.run(show, signal);
				return undefined;
			}
		});
		expect(result).toEqual({ status: 'complete', scanned: 1 });
		expect(f.items).toEqual([uri(2), uri(1)]);
		const saved = (await loadCloudProgress('dimension-door', f.request))!.progress;
		expect(saved.episodes['episode-1']).toEqual(f.progress.episodes['episode-1']);
		expect(saved.episodes['episode-2'].tracks.map((t) => t.checked)).toEqual([true, false]);
		expect(saved.playlist.linkedPlaylistId).toBe(playlistId);
		expect(f.requests.some((r) => r.url.endsWith('/me/playlists'))).toBe(false);
	});
	it('a coordination rejection is busy, not an ambiguous mutation or external change', async () => {
		const f = await fixture();
		await f.enable();
		f.requests.length = 0;
		const claim = await f.store.acquire('scheduled');
		const response = await POST({
			fetch: f.request,
			request: new Request('https://nts2spotify.vincentvanderveken.com/api/spotify/playlist', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					operation: 'preview',
					playlistId,
					...automaticPlaylistTarget(f.progress)
				})
			})
		} as Parameters<typeof POST>[0]);
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: 'playlist_busy' });
		expect(f.requests).toEqual([]);
		await f.store.release(claim.lease!.id);
		const target = automaticPlaylistTarget(f.progress);
		const result = await runPlaylistSyncBatches({
			target,
			record: {
				version: 1,
				revision: 0,
				catalogueAlias: 'dimension-door',
				operationId: 'operation_1234567890',
				playlistId,
				targetFingerprint: await fingerprintPlaylistSyncTarget(playlistId, target),
				totalTrackCount: 1,
				confirmedPosition: 0,
				phase: 'ready',
				mode: 'updated',
				startedAt: Date.now(),
				updatedAt: Date.now()
			},
			previewFingerprint: 'a'.repeat(64),
			persist: async () => {},
			request: async () => ({
				response: new Response(null, { status: 409 }),
				body: { error: 'playlist_busy' }
			})
		});
		expect(result.record.phase).toBe('interrupted');
		expect(result.record.reason).toBe('unavailable');
	});
	it('defaults off and makes no Spotify calls for disabled or unchanged targets', async () => {
		const f = await fixture();
		f.requests.length = 0;
		await f.service.run('dimension-door', f.signal);
		expect(f.requests).toEqual([]);
		await f.enable();
		await f.service.run('dimension-door', f.signal);
		expect(f.requests).toEqual([]);
	});
	it('requires linkage and explicit app-created confirmation; enabling is read-only', async () => {
		const f = await fixture();
		await expect(f.service.configure('dimension-door', true, false, f.signal)).rejects.toThrow();
		await f.enable();
		expect(f.writes()).toEqual([]);
		delete f.progress.playlist.linkedPlaylistId;
		await expect(f.service.configure('dimension-door', true, true, f.signal)).rejects.toThrow();
	});
	it('distinguishes active work from a durable Spotify cooldown before any Spotify reads', async () => {
		const f = await fixture();
		f.requests.length = 0;
		const claim = await f.store.acquire('scheduled');
		await expect(f.service.configure('dimension-door', true, true, f.signal)).rejects.toMatchObject(
			{ code: 'playlist_busy', status: 409, retryUntil: 0 }
		);
		await f.store.release(claim.lease!.id);
		await f.store.cooldown(60, 'rate-limited');
		await expect(f.service.configure('dimension-door', true, true, f.signal)).rejects.toMatchObject(
			{ code: 'spotify_rate_limited', status: 429, retryUntil: expect.any(Number) }
		);
		expect(f.requests).toEqual([]);
		expect(await f.service.get('dimension-door')).toBeNull();
	});
	it('reports the manual-action hold and enables read-only after it expires', async () => {
		const f = await fixture();
		const retryUntil = f.now() + 5 * 60_000;
		await f.store.putAutomation(
			'owned-' + createHash('sha256').update(playlistId).digest('hex'),
			{ appCreated: true, manualUntil: retryUntil, uncertain: false },
			null
		);
		f.requests.length = 0;
		await expect(f.service.configure('dimension-door', true, true, f.signal)).rejects.toMatchObject(
			{ code: 'playlist_manual_wait', status: 409, retryUntil }
		);
		expect(f.requests).toEqual([]);
		f.advance(5 * 60_000 + 1);
		await f.service.configure('dimension-door', true, true, f.signal);
		expect((await f.state()).enabled).toBe(true);
		expect(f.writes()).toEqual([]);
	});
	it('distinguishes missing cloud progress, linkage and mismatched Spotify contents', async () => {
		const f = await fixture();
		vi.spyOn(f.service, 'load').mockResolvedValueOnce(null);
		await expect(f.service.configure('dimension-door', true, true, f.signal)).rejects.toMatchObject(
			{ code: 'save_cloud_progress_first' }
		);
		f.progress.playlist.creationPending = true;
		await expect(f.service.configure('dimension-door', true, true, f.signal)).rejects.toMatchObject(
			{ code: 'linked_playlist_required' }
		);
		delete f.progress.playlist.creationPending;
		f.external();
		await expect(f.service.configure('dimension-door', true, true, f.signal)).rejects.toMatchObject(
			{ code: 'playlist_sync_required' }
		);
		expect(f.writes()).toEqual([]);
		expect(await f.service.get('dimension-door')).toBeNull();
	});
	it.each([
		[401, 'spotify_authentication'],
		[403, 'playlist_inaccessible'],
		[404, 'playlist_not_found'],
		[503, 'spotify_unavailable']
	])('preserves the reason for a read-only Spotify preview failure (%s)', async (status, code) => {
		const f = await fixture();
		f.setOverride((url) =>
			url.includes('/playlists/') ? new Response(null, { status }) : undefined
		);
		await expect(f.service.configure('dimension-door', true, true, f.signal)).rejects.toMatchObject(
			{ code, status }
		);
		expect(f.writes()).toEqual([]);
		expect(await f.service.get('dimension-door')).toBeNull();
	});
	it('reports a preview 429 and preserves its shared retry deadline', async () => {
		const f = await fixture();
		f.setOverride((url) =>
			url.includes('/playlists/')
				? new Response(null, { status: 429, headers: { 'Retry-After': '60' } })
				: undefined
		);
		await expect(f.service.configure('dimension-door', true, true, f.signal)).rejects.toMatchObject(
			{ code: 'spotify_rate_limited', status: 429, retryUntil: expect.any(Number) }
		);
		const claim = await f.store.acquire('playlist');
		expect(claim.lease).toBeUndefined();
		expect(claim.cooldownUntil).toBeGreaterThan(Date.now());
		expect(f.writes()).toEqual([]);
	});
	it('uses the same playlist, newest first, deduplication, and preserves uncertain/manual choices', async () => {
		const f = await fixture();
		await f.enable();
		f.change([
			track(2),
			track(1),
			track(3, false, false),
			track(4, true, false),
			track(5, false, true)
		]);
		const before = structuredClone(f.progress);
		const metrics = getSpotifySessionMetrics();
		await f.service.run('dimension-door', f.signal);
		expect(f.items).toEqual([uri(2), uri(1), uri(4)]);
		expect(f.progress).toEqual(before);
		expect(f.requests.some((r) => r.url.endsWith('/me/playlists'))).toBe(false);
		expect(f.writes().map((r) => r.method)).toEqual(['PUT', 'PUT']);
		expect((await f.state()).status).toBe('updated');
		expect((await f.state()).added).toBe(2);
		expect(getSpotifySessionMetrics()).toEqual(metrics);
		f.requests.length = 0;
		await f.service.run('dimension-door', f.signal);
		expect(f.requests).toEqual([]);
	});
	it('keeps oldest-first and within-episode ordering', async () => {
		const f = await fixture();
		f.progress.playlist.order = 'oldest-first';
		await f.enable();
		f.change([track(3), track(2), track(1)]);
		await f.service.run('dimension-door', f.signal);
		expect(f.items).toEqual([uri(1), uri(3), uri(2)]);
	});
	it('settles an acknowledged 100/181 prefix and resumes append without replacement', async () => {
		const f = await fixture();
		await f.enable();
		f.change(Array.from({ length: 181 }, (_, i) => track(i + 1)));
		let writes = 0;
		f.setOverride((_url, init) => {
			if (init?.method === 'PUT' && _url.endsWith('/items') && ++writes === 1) f.setStale(3);
			return undefined;
		});
		await f.service.run('dimension-door', f.signal);
		expect(f.items).toHaveLength(100);
		expect((await f.state()).status).toBe('settling');
		// Pending work must not be reported as the last completed update.
		expect((await f.state()).added).toBe(0);
		expect((await f.state()).lastUpdatedAt).toBe(0);
		f.advance(6000);
		f.setStale(0);
		f.setOverride(undefined);
		await f.service.run('dimension-door', f.signal);
		expect(f.items).toEqual(Array.from({ length: 181 }, (_, i) => uri(i + 1)));
		expect((await f.state()).added).toBe(180);
		expect((await f.state()).lastUpdatedAt).toBeGreaterThan(0);
		expect(
			f
				.writes()
				.filter((r) => r.url.endsWith('/items'))
				.map((r) => r.method)
		).toEqual(['PUT', 'POST']);
	});
	it('completes 1,508 tracks in 100-item batches with exact order', async () => {
		const f = await fixture();
		await f.enable();
		f.change(Array.from({ length: 1508 }, (_, i) => track(i + 1)));
		await f.service.run('dimension-door', f.signal);
		expect(f.items).toEqual(Array.from({ length: 1508 }, (_, i) => uri(i + 1)));
		const batches = f.writes().filter((r) => r.url.endsWith('/items'));
		expect(batches).toHaveLength(16);
		expect(batches.map((r) => (r.body as { uris: string[] }).uris.length)).toEqual([
			...Array(15).fill(100),
			8
		]);
	});
	it('pauses for revoked authorization and does not damage progress', async () => {
		const f = await fixture();
		await f.enable();
		f.change();
		await f.auth.disconnect();
		await f.service.run('dimension-door', f.signal);
		expect((await f.state()).status).toBe('authentication');
		expect(f.writes()).toEqual([]);
		expect(f.progress.episodes['episode-1'].status).toBe('done');
	});
	it('honors durable cooldown without refreshing or reading Spotify', async () => {
		const f = await fixture();
		await f.enable();
		f.change();
		await f.store.cooldown(30785, 'quota-exceeded');
		await f.service.run('dimension-door', f.signal);
		expect((await f.state()).status).toBe('cooldown');
		expect(f.requests).toEqual([]);
	});
	it('persists a new 429 cooldown and leaves the target retryable without mutation', async () => {
		const f = await fixture();
		await f.enable();
		f.change();
		f.setOverride(() => new Response(null, { status: 429, headers: { 'Retry-After': '30785' } }));
		await f.service.run('dimension-door', f.signal);
		expect((await f.state()).status).toBe('cooldown');
		expect(f.writes()).toEqual([]);
		expect((await f.store.acquire('scheduled')).cooldownUntil).toBeGreaterThan(Date.now());
	});
	it('detects external edits and disables automatic writes', async () => {
		const f = await fixture();
		await f.enable();
		f.change();
		f.external();
		await f.service.run('dimension-door', f.signal);
		expect((await f.state()).status).toBe('external-change');
		expect(f.writes()).toEqual([]);
	});
	it('quarantines an ambiguous mutation across a new service instance and never re-appends', async () => {
		const f = await fixture();
		await f.enable();
		f.change();
		f.setOverride((url, init) =>
			url.endsWith('/items') && init?.method === 'PUT'
				? new Response(null, { status: 503 })
				: undefined
		);
		await f.service.run('dimension-door', f.signal);
		const state = await f.state();
		expect(state.sync?.phase).toBe('uncertain');
		expect(state.status).toBe('uncertain');
		f.requests.length = 0;
		await f.service.run('dimension-door', f.signal);
		expect(f.requests).toEqual([]);
		f.advance(6 * 60_000);
		f.setOverride(undefined);
		await f.service.run('dimension-door', f.signal);
		expect(f.writes()).toEqual([]);
		expect((await f.state()).sync?.reason).toBe('uncertain');
	});
	it('excludes simultaneous manual scans/writes and honors a disabled setting', async () => {
		const f = await fixture();
		await f.enable();
		f.change();
		const lease = await f.store.acquire('manual');
		await f.service.run('dimension-door', f.signal);
		expect((await f.state()).status).toBe('busy');
		expect(f.requests).toEqual([]);
		await f.store.release(lease.lease!.id);
		await f.service.configure('dimension-door', false, false, f.signal);
		await f.service.run('dimension-door', f.signal);
		expect(f.requests).toEqual([]);
	});
	it('later manual additions update the same playlist and advance the automatic baseline', async () => {
		const f = await fixture();
		await f.enable();
		f.change();
		await f.service.run('dimension-door', f.signal);
		f.progress.episodes['episode-2'].tracks[2].checked = true;
		const target = automaticPlaylistTarget(f.progress);
		const preview = await f.service.execute(
			{ operation: 'preview', playlistId, ...target },
			'dummy-access',
			f.signal
		);
		const event = {
			fetch: f.request,
			request: new Request('https://nts2spotify.vincentvanderveken.com/api/spotify/playlist', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					operation: 'apply-batch',
					playlistId,
					previewFingerprint: preview.body.previewFingerprint,
					...target
				})
			})
		} as Parameters<typeof POST>[0];
		expect((await POST(event)).status).toBe(200);
		expect(f.items).toEqual([uri(2), uri(1), uri(3)]);
		f.advance(6 * 60_000);
		const count = f.writes().length;
		await f.service.run('dimension-door', f.signal);
		expect(f.writes()).toHaveLength(count);
		expect((await f.state()).status).toBe('unchanged');
	});
	it.each([false, true])(
		'completes a hosted manual 257-track target with plain or observed escaped descriptions (escaped=%s)',
		async (escaped) => {
			const f = await fixture();
			await f.enable();
			f.change(Array.from({ length: 257 }, (_, i) => track(i + 1)));
			f.progress.playlist.description = "Tracks played on Jim O'Rourke & guests.";
			let description = 'Old description';
			f.setOverride((url, init) => {
				if (url.endsWith('/' + playlistId) && init?.method === 'PUT') {
					description = JSON.parse(String(init.body)).description;
					if (escaped) description = description.replaceAll('&', '&amp;').replaceAll("'", '&#x27;');
				}
				return undefined;
			});
			// Keep snapshot and ordered items real; change only Spotify's description representation.
			const upstream = async (input: RequestInfo | URL, init?: RequestInit) => {
				const response = await f.request(input, init);
				if (String(input).includes('snapshot_id,name,description,public')) {
					return Response.json({ ...(await response.json()), description });
				}
				return response;
			};
			const request = async (body: unknown) => {
				const response = await POST({
					fetch: upstream,
					request: new Request('https://nts2spotify.vincentvanderveken.com/api/spotify/playlist', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify(body)
					})
				} as never);
				return { response, body: await response.json() };
			};
			const target = automaticPlaylistTarget(f.progress);
			const reviewed = structuredClone(f.progress);
			const preview = await request({ operation: 'preview', playlistId, ...target });
			expect(preview.body.descriptionChanged).toBe(true);
			const clock = Date.now();
			const outcome = await runPlaylistSyncBatches({
				record: {
					version: 1,
					revision: 0,
					catalogueAlias: 'dimension-door',
					operationId: 'manual_123456789012',
					playlistId,
					targetFingerprint: await fingerprintPlaylistSyncTarget(playlistId, target),
					totalTrackCount: 257,
					confirmedPosition: 0,
					phase: 'interrupted',
					mode: 'updated',
					startedAt: clock,
					updatedAt: clock,
					restartRequired: true
				},
				target,
				previewFingerprint: preview.body.previewFingerprint,
				request,
				persist: async () => undefined,
				delay: async () => undefined
			});
			expect(outcome.type).toBe('completed');
			expect(f.items).toEqual(target.tracks);
			expect(f.progress).toEqual(reviewed);
			expect(
				f
					.writes()
					.filter((r) => r.url.endsWith('/items'))
					.map((r) => [r.method, (r.body as { uris: string[] }).uris.length])
			).toEqual([
				['PUT', 100],
				['POST', 100],
				['POST', 57]
			]);
			expect(f.requests.some((r) => r.url.endsWith('/me/playlists'))).toBe(false);
			const exact = await request({ operation: 'preview', playlistId, ...target });
			expect(exact.body.synchronized).toBe(true);
			const registry = await f.store.getAutomation(
				'owned-' + createHash('sha256').update(playlistId).digest('hex'),
				(value: unknown): value is Record<string, unknown> =>
					Boolean(value && typeof value === 'object')
			);
			expect(registry!.value).toMatchObject({
				baseline: exact.body.stateFingerprint,
				uncertain: false
			});
			expect(registry!.value.target).toBeUndefined();
		}
	);
	it.each([false, true])(
		'recovers a blocked 100/257 acknowledged prefix without another replacement or playlist creation (apostrophe representation=%s)',
		async (encoded) => {
			const f = await fixture();
			await f.enable();
			f.change(Array.from({ length: 257 }, (_, i) => track(i + 1)));
			f.progress.playlist.description =
				"A comprehensive archive of tracks played on Jim O'Rourke on NTS Radio, covering broadcasts from 20 January 2022 through 6 August 2026. Some tracks unavailable on Spotify may be missing.";
			const target = automaticPlaylistTarget(f.progress);
			let stale = true;
			const upstream = async (input: RequestInfo | URL, init?: RequestInit) => {
				const response = await f.request(input, init);
				if (String(input).includes('snapshot_id,name,description,public'))
					return Response.json({
						...(await response.json()),
						description: stale
							? 'Old coverage description'
							: encoded
								? target.description.replaceAll("'", '&#x27;')
								: target.description
					});
				return response;
			};
			const request = async (body: unknown) => {
				const response = await POST({
					fetch: upstream,
					request: new Request('https://nts2spotify.vincentvanderveken.com/api/spotify/playlist', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify(body)
					})
				} as never);
				return { response, body: await response.json() };
			};
			const preview = await request({ operation: 'preview', playlistId, ...target });
			const clock = Date.now();
			let saved = {
				version: 1,
				revision: 0,
				catalogueAlias: 'dimension-door',
				operationId: 'recovery_1234567890',
				playlistId,
				targetFingerprint: await fingerprintPlaylistSyncTarget(playlistId, target),
				totalTrackCount: 257,
				confirmedPosition: 0,
				phase: 'interrupted',
				mode: 'updated',
				startedAt: clock,
				updatedAt: clock,
				restartRequired: true
			} as CatalogPlaylistSyncRecord;
			const persist = async (next: CatalogPlaylistSyncRecord) => {
				saved = structuredClone({ ...next, revision: saved.revision + 1 });
				return saved;
			};
			const first = await runPlaylistSyncBatches({
				record: saved,
				target,
				request,
				persist,
				previewFingerprint: preview.body.previewFingerprint,
				now: () => Date.now(),
				delay: async () => f.advance(31_000)
			});
			expect(first.record.phase).toBe('blocked');
			expect(first.record.confirmedPosition).toBe(100);
			expect(first.settlementDiagnostic).toContain('description');
			expect(f.items).toEqual(target.tracks.slice(0, 100));
			// A fresh read observes the acknowledged metadata. Do not infer its outcome
			// from elapsed time: recovery must prove the exact snapshot and ordered prefix.
			stale = false;
			const restored = structuredClone(saved);
			const second = await runPlaylistSyncBatches({
				record: restored,
				target,
				request,
				persist,
				recoverAcknowledgedPrefix: true,
				delay: async () => undefined
			});
			expect(second.type).toBe('completed');
			expect(second.record.operationId).toBe(restored.operationId);
			expect(second.record.playlistId).toBe(playlistId);
			expect(second.record.confirmedPosition).toBe(257);
			expect(f.items).toEqual(target.tracks);
			expect(
				f
					.writes()
					.filter((r) => r.url.endsWith('/items'))
					.map((r) => [r.method, (r.body as { uris: string[] }).uris.length])
			).toEqual([
				['PUT', 100],
				['POST', 100],
				['POST', 57]
			]);
			expect(f.requests.some((r) => r.url.endsWith('/me/playlists'))).toBe(false);
			expect(
				f
					.writes()
					.filter((r) => r.url.endsWith('/' + playlistId))
					.map((r) => r.body)
			).toEqual([{ name: target.name, description: target.description, public: target.public }]);
			expect(f.progress.playlist.linkedPlaylistId).toBe(playlistId);
			expect(
				(await request({ operation: 'preview', playlistId, ...target })).body.synchronized
			).toBe(true);
		}
	);
	it.each([
		{ description: "Jim O'Rourke archive", encoded: 'Jim O&#x27;Rourke archive' },
		{
			description: 'Crossed Wires w/ Amanda Siegel',
			encoded: 'Crossed Wires w&#x2F; Amanda Siegel'
		},
		{ description: "Show w/ Jim O'Rourke", encoded: 'Show w&#x2F; Jim O&#x27;Rourke' },
		{
			description: 'Channeling w/ Ivan Smagghe & Nathan Gregory Wilkins',
			encoded: 'Channeling w&#x2F; Ivan Smagghe &amp; Nathan Gregory Wilkins'
		}
	])(
		'verifies automatic updates against observed encoded reads using raw baselines ($description)',
		async ({ description, encoded }) => {
			const f = await fixture();
			f.progress.playlist.description = description;
			f.setOverride((url) =>
				url.includes('snapshot_id,name,description,public')
					? Response.json({
							id: playlistId,
							owner: { id: 'owner' },
							snapshot_id: 'initial',
							name: f.progress.playlist.title,
							description: encoded,
							public: false
						})
					: undefined
			);
			await f.enable();
			f.setOverride(undefined);
			f.change();
			// Preserve the real changing snapshot while encoding only description reads.
			const upstream: typeof fetch = async (input, init) => {
				const response = await f.request(input, init);
				if (String(input).includes('snapshot_id,name,description,public')) {
					const metadata = await response.json();
					return Response.json({
						...metadata,
						description: metadata.description
							.replaceAll('&', '&amp;')
							.replaceAll("'", '&#x27;')
							.replaceAll('/', '&#x2F;')
					});
				}
				return response;
			};
			const service = new AutomaticPlaylistService(
				f.store,
				upstream,
				f.auth,
				Date.now,
				async () => ({ progress: structuredClone(f.progress), version: 'updated' }),
				async () => {},
				async () => 'updated'
			);
			const reviewed = structuredClone(f.progress);
			await service.run('dimension-door', f.signal);
			expect((await f.state()).status).toBe('updated');
			expect(f.items).toEqual(automaticPlaylistTarget(f.progress).tracks);
			expect(f.progress).toEqual(reviewed);
			expect(f.requests.some((r) => r.url.endsWith('/me/playlists'))).toBe(false);
			expect(f.writes().find((r) => r.url.endsWith('/' + playlistId))?.body).toMatchObject({
				description
			});
			const exact = await service.execute(
				{ operation: 'preview', playlistId, ...automaticPlaylistTarget(f.progress) },
				'dummy-access',
				f.signal
			);
			expect(exact.body.synchronized).toBe(true);
			expect((await f.state()).baseline).toBe(exact.body.stateFingerprint);
		}
	);
	it('public status omits tokens, targets, lease data and recovery diagnostics', async () => {
		const f = await fixture();
		await f.enable();
		const publicState = publicAutomaticPlaylistState(await f.state());
		expect(Object.keys(publicState).sort()).toEqual([
			'added',
			'awaitingReview',
			'enabled',
			'lastUpdatedAt',
			'playlistId',
			'retryUntil',
			'status'
		]);
		expect(JSON.stringify([...f.fs.documents.values()])).not.toContain('dummy-refresh');
	});
	it('retains a manual target fence and durable cooldown when final read verification is rate limited', async () => {
		const f = await fixture();
		await f.enable();
		f.change();
		const target = automaticPlaylistTarget(f.progress);
		const preview = await f.service.execute(
			{ operation: 'preview', playlistId, ...target },
			'dummy-access',
			f.signal
		);
		let acknowledged = false;
		f.setOverride((url, init) => {
			if (url.endsWith('/items') && init?.method === 'PUT') acknowledged = true;
			if (acknowledged && url.includes('/items?'))
				return new Response(null, { status: 429, headers: { 'Retry-After': '30600' } });
			return undefined;
		});
		const response = await POST({
			fetch: f.request,
			request: new Request('https://nts2spotify.vincentvanderveken.com/api/spotify/playlist', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					operation: 'apply-batch',
					playlistId,
					previewFingerprint: preview.body.previewFingerprint,
					...target
				})
			})
		} as never);
		expect(response.status).toBe(200);
		expect((await response.json()).confirmedPosition).toBe(target.tracks.length);
		const registry = await f.store.getAutomation(
			'owned-' + createHash('sha256').update(playlistId).digest('hex'),
			(value: unknown): value is Record<string, unknown> =>
				Boolean(value && typeof value === 'object')
		);
		expect(registry!.value.target).toEqual(target);
		expect(registry!.value.uncertain).toBe(false);
		const claim = await f.store.acquire('playlist');
		expect(claim.lease).toBeUndefined();
		expect(claim.cooldownUntil).toBeGreaterThan(Date.now() + 8 * 3600_000);
		expect(f.writes().filter((r) => r.url.endsWith('/items'))).toHaveLength(1);
	});
	it('rejects mismatched owner even with a valid token', async () => {
		const f = await fixture();
		f.setOverride((url) =>
			url.endsWith('/me') ? Response.json({ id: 'other-owner' }) : undefined
		);
		await expect(f.auth.connect('dummy-access', 'dummy-refresh')).rejects.toBeInstanceOf(
			BackgroundAuthorizationError
		);
		const response = await f.service.execute(
			{ operation: 'verify', playlistId },
			'dummy-access',
			f.signal
		);
		expect(response.response.status).toBe(403);
		expect(f.writes()).toEqual([]);
	});
	it('never creates a playlist during read-only preview', async () => {
		const f = await fixture();
		f.requests.length = 0;
		await f.service.execute(
			{ operation: 'preview', playlistId, ...automaticPlaylistTarget(f.progress) },
			'dummy-access',
			f.signal
		);
		expect(f.writes()).toEqual([]);
	});
	it('preserves a dispatch fence when acknowledgement persistence fails', async () => {
		const f = await fixture();
		await f.enable();
		f.change();
		const original = f.store.putAutomation.bind(f.store);
		let failures = 0;
		vi.spyOn(f.store, 'putAutomation').mockImplementation(async (id, value, version) => {
			const sync = (value as { sync?: { phase: string } }).sync;
			if (
				id === 'playlist-dimension-door' &&
				(sync?.phase === 'settling' || sync?.phase === 'uncertain') &&
				failures++ < 2
			)
				throw new Error('fixture storage unavailable');
			return original(id, value, version);
		});
		await f.service.run('dimension-door', f.signal);
		expect((await f.state()).sync?.phase).toBe('dispatching');
		f.requests.length = 0;
		f.advance(6 * 60_000);
		await f.service.run('dimension-door', f.signal);
		expect(f.writes()).toEqual([]);
		expect((await f.state()).sync?.reason).toBe('uncertain');
	});
	it('pause never removes an ambiguous operation fence or permits another manual write', async () => {
		const f = await fixture();
		await f.enable();
		f.change();
		f.setOverride((url, init) =>
			url.endsWith('/items') && init?.method === 'PUT'
				? new Response(null, { status: 503 })
				: undefined
		);
		await f.service.run('dimension-door', f.signal);
		await f.service.configure('dimension-door', false, false, f.signal);
		expect((await f.state()).sync?.phase).toBe('uncertain');
		f.setOverride(undefined);
		f.requests.length = 0;
		await expect(f.service.configure('dimension-door', true, true, f.signal)).rejects.toMatchObject(
			{
				code: 'playlist_sync_uncertain'
			}
		);
		expect(f.writes()).toEqual([]);
	});
});
