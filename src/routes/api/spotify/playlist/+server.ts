import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getAccessToken } from '$lib/utils/auth.server';
import {
	isSafeRetryAfterSeconds,
	isSpotifyPlaylistId,
	spotifyPlaylistUrl,
	uniqueSpotifyUris
} from '$lib/utils/catalog-scan';
import {
	abortableDelay,
	createAbortError,
	createAbortScope,
	isAbortError,
	RequestTimeoutError,
	throwIfAborted
} from '$lib/utils/abort';
import { fetchWithTimeout } from '$lib/utils/request';
import {
	compareSpotifyPlaylist,
	canonicalSpotifyTrackUri,
	fingerprintSpotifyPlaylistPreview,
	fingerprintSpotifyPlaylist,
	isSpotifyPlaylistFingerprint,
	spotifyPlaylistDescriptionMatches,
	spotifyPlaylistItemTrackUri
} from '$lib/utils/playlist-preview.server';

const SPOTIFY_PLAYLIST_TIMEOUT_MS = 20_000;
const SPOTIFY_PLAYLIST_ROUTE_TIMEOUT_MS = 5 * 60 * 1000;
export const _SPOTIFY_PLAYLIST_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const SPOTIFY_PLAYLIST_MAX_TRACKS = 10_000;

type PlaylistTargetRequest = {
	name: string;
	description: string;
	tracks: string[];
	public: boolean;
};

type PlaylistCreateRequest = Omit<PlaylistTargetRequest, 'tracks'> & { operation: 'create' };

type PlaylistPreviewRequest = PlaylistTargetRequest & {
	operation: 'preview';
	playlistId: string;
};

type PlaylistApplyBatchRequest = PlaylistTargetRequest & {
	confirmLegacyRecovery?: true;
	operation: 'apply-batch' | 'add-missing';
	playlistId: string;
	previewFingerprint: string;
};

type PlaylistAppendRequest = {
	operation: 'append';
	playlistId: string;
	operationId: string;
	targetFingerprint: string;
	expectedSnapshotId: string;
	position: number;
	totalTrackCount: number;
	tracks: string[];
	name: string;
	description: string;
	public: boolean;
};

type PlaylistVerifyRequest = { operation: 'verify'; playlistId: string };
type PlaylistSettleRequest = Omit<
	PlaylistAppendRequest,
	'operation' | 'operationId' | 'targetFingerprint' | 'position' | 'totalTrackCount' | 'tracks'
> & { operation: 'settle'; expectedTracks?: string[]; recoverSnapshot?: boolean };
type PlaylistRequest =
	| PlaylistCreateRequest
	| PlaylistPreviewRequest
	| PlaylistApplyBatchRequest
	| PlaylistAppendRequest
	| PlaylistVerifyRequest
	| PlaylistSettleRequest;

type SpotifyPlaylistFailureCategory =
	| 'authentication'
	| 'rate-limit'
	| 'not-found'
	| 'inaccessible'
	| 'ownership'
	| 'request-rejected'
	| 'upstream'
	| 'invalid-response'
	| 'network'
	| 'timeout'
	| 'stale-preview'
	| 'stale-sync';

class SpotifyPlaylistFailure extends Error {
	constructor(
		readonly category: SpotifyPlaylistFailureCategory,
		readonly retryAfterSeconds?: number
	) {
		super('Spotify playlist operation failed');
		this.name = 'SpotifyPlaylistFailure';
	}
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	Boolean(value && typeof value === 'object' && !Array.isArray(value));

const SAFE_OPERATION_ID = /^[A-Za-z0-9_-]{16,128}$/;
const SAFE_SNAPSHOT_ID = /^[\x21-\x7e]{1,500}$/;

const parseRetryAfter = (value: string | null) => {
	const source = value?.trim() ?? '';
	const seconds = /^\d+$/.test(source) ? Number(source) : Number.NaN;
	return isSafeRetryAfterSeconds(seconds) ? seconds : 1;
};

const readChunk = <T>(reader: ReadableStreamDefaultReader<T>, signal: AbortSignal) =>
	new Promise<ReadableStreamReadResult<T>>((resolve, reject) => {
		throwIfAborted(signal);
		let settled = false;
		const finish = (callback: () => void) => {
			if (settled) return;
			settled = true;
			signal.removeEventListener('abort', onAbort);
			callback();
		};
		const onAbort = () => {
			void reader.cancel().catch(() => undefined);
			finish(() => reject(createAbortError()));
		};
		signal.addEventListener('abort', onAbort, { once: true });
		reader.read().then(
			(result) => finish(() => resolve(result)),
			(cause) => finish(() => reject(cause))
		);
	});

const readBoundedPlaylistRequestBody = async (request: Request, signal: AbortSignal) => {
	const declaredLengthHeader = request.headers.get('Content-Length');
	if (declaredLengthHeader && /^\d+$/.test(declaredLengthHeader.trim())) {
		const declaredLength = Number(declaredLengthHeader);
		if (
			!Number.isSafeInteger(declaredLength) ||
			declaredLength > _SPOTIFY_PLAYLIST_MAX_PAYLOAD_BYTES
		) {
			throw new SpotifyPlaylistFailure('request-rejected');
		}
	}
	if (!request.body) throw new SpotifyPlaylistFailure('request-rejected');

	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await readChunk(reader, signal);
			if (done) break;
			total += value.byteLength;
			if (total > _SPOTIFY_PLAYLIST_MAX_PAYLOAD_BYTES) {
				await reader.cancel().catch(() => undefined);
				throw new SpotifyPlaylistFailure('request-rejected');
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}

	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		throw new SpotifyPlaylistFailure('request-rejected');
	}
};

export const _parseRequest = async (
	request: Request,
	signal: AbortSignal
): Promise<PlaylistRequest> => {
	let value: unknown;
	try {
		value = JSON.parse(await readBoundedPlaylistRequestBody(request, signal));
	} catch (cause) {
		if (cause instanceof SpotifyPlaylistFailure || isAbortError(cause)) throw cause;
		throw new SpotifyPlaylistFailure('request-rejected');
	}
	if (!isRecord(value)) throw new SpotifyPlaylistFailure('request-rejected');

	if (value.operation === 'verify') {
		if (!isSpotifyPlaylistId(value.playlistId)) {
			throw new SpotifyPlaylistFailure('request-rejected');
		}
		return { operation: 'verify', playlistId: value.playlistId };
	}
	if (value.operation === 'settle') {
		if (
			!isSpotifyPlaylistId(value.playlistId) ||
			typeof value.expectedSnapshotId !== 'string' ||
			!SAFE_SNAPSHOT_ID.test(value.expectedSnapshotId) ||
			typeof value.name !== 'string' ||
			!value.name.trim() ||
			value.name.length > 100 ||
			typeof value.description !== 'string' ||
			value.description.length > 300 ||
			typeof value.public !== 'boolean' ||
			(value.recoverSnapshot !== undefined && typeof value.recoverSnapshot !== 'boolean') ||
			(value.recoverSnapshot === true &&
				(!Array.isArray(value.expectedTracks) || value.expectedTracks.length === 0)) ||
			(value.expectedTracks !== undefined &&
				(!Array.isArray(value.expectedTracks) ||
					value.expectedTracks.length > SPOTIFY_PLAYLIST_MAX_TRACKS ||
					!value.expectedTracks.every((uri: unknown) => canonicalSpotifyTrackUri(uri))))
		)
			throw new SpotifyPlaylistFailure('request-rejected');
		return {
			operation: 'settle',
			playlistId: value.playlistId,
			expectedSnapshotId: value.expectedSnapshotId,
			name: value.name.trim(),
			description: value.description,
			public: value.public,
			...(value.recoverSnapshot === true ? { recoverSnapshot: true } : {}),
			...(value.expectedTracks === undefined
				? {}
				: { expectedTracks: value.expectedTracks as string[] })
		};
	}
	if (value.operation === 'append') {
		const name = typeof value.name === 'string' ? value.name.trim() : '';
		if (
			!isSpotifyPlaylistId(value.playlistId) ||
			typeof value.operationId !== 'string' ||
			!SAFE_OPERATION_ID.test(value.operationId) ||
			!isSpotifyPlaylistFingerprint(value.targetFingerprint) ||
			typeof value.expectedSnapshotId !== 'string' ||
			!SAFE_SNAPSHOT_ID.test(value.expectedSnapshotId) ||
			!Number.isSafeInteger(value.position) ||
			(value.position as number) < 0 ||
			!Number.isSafeInteger(value.totalTrackCount) ||
			(value.totalTrackCount as number) < 0 ||
			(value.totalTrackCount as number) > SPOTIFY_PLAYLIST_MAX_TRACKS ||
			!Array.isArray(value.tracks) ||
			value.tracks.length === 0 ||
			value.tracks.length > 100 ||
			!value.tracks.every((track) => canonicalSpotifyTrackUri(track) !== null) ||
			(value.position as number) + value.tracks.length > (value.totalTrackCount as number) ||
			name.length === 0 ||
			name.length > 100 ||
			typeof value.description !== 'string' ||
			value.description.length > 300 ||
			typeof value.public !== 'boolean'
		) {
			throw new SpotifyPlaylistFailure('request-rejected');
		}
		return {
			operation: 'append',
			playlistId: value.playlistId,
			operationId: value.operationId,
			targetFingerprint: value.targetFingerprint,
			expectedSnapshotId: value.expectedSnapshotId,
			position: value.position as number,
			totalTrackCount: value.totalTrackCount as number,
			tracks: value.tracks as string[],
			name,
			description: value.description,
			public: value.public
		};
	}
	if (
		value.operation !== 'create' &&
		value.operation !== 'preview' &&
		value.operation !== 'apply-batch' &&
		value.operation !== 'add-missing'
	) {
		throw new SpotifyPlaylistFailure('request-rejected');
	}

	const name = typeof value.name === 'string' ? value.name.trim() : '';
	const description = value.description;
	const isPublic = value.public === undefined ? true : value.public;
	const playlistId = value.playlistId;
	if (
		name.length === 0 ||
		name.length > 100 ||
		typeof description !== 'string' ||
		description.length > 300 ||
		typeof isPublic !== 'boolean'
	) {
		throw new SpotifyPlaylistFailure('request-rejected');
	}
	if (value.operation === 'create') {
		if (playlistId !== undefined || value.tracks !== undefined) {
			throw new SpotifyPlaylistFailure('request-rejected');
		}
		return { operation: 'create', name, description, public: isPublic };
	}
	const tracks = value.tracks;
	if (
		!Array.isArray(tracks) ||
		tracks.length > SPOTIFY_PLAYLIST_MAX_TRACKS ||
		!tracks.every((track) => canonicalSpotifyTrackUri(track) !== null) ||
		!isSpotifyPlaylistId(playlistId)
	) {
		throw new SpotifyPlaylistFailure('request-rejected');
	}

	const common = {
		name,
		description,
		tracks: uniqueSpotifyUris(tracks as string[]),
		public: isPublic
	};
	if (value.operation === 'preview') {
		if (!isSpotifyPlaylistId(playlistId)) throw new SpotifyPlaylistFailure('request-rejected');
		return { operation: 'preview', playlistId, ...common };
	}
	if (
		!isSpotifyPlaylistFingerprint(value.previewFingerprint) ||
		(value.confirmLegacyRecovery !== undefined &&
			(value.operation !== 'add-missing' || value.confirmLegacyRecovery !== true))
	) {
		throw new SpotifyPlaylistFailure('request-rejected');
	}
	return {
		operation: value.operation,
		playlistId: playlistId as string,
		previewFingerprint: value.previewFingerprint,
		...(value.confirmLegacyRecovery === true ? { confirmLegacyRecovery: true } : {}),
		...common
	};
};

const requestSpotify = async (
	request: typeof fetch,
	input: RequestInfo | URL,
	init: RequestInit,
	parentSignal: AbortSignal,
	options: { json?: boolean; notFound?: boolean; inaccessible?: boolean } = {}
) => {
	try {
		return await fetchWithTimeout(
			request,
			input,
			init,
			SPOTIFY_PLAYLIST_TIMEOUT_MS,
			async (response) => {
				if (response.status === 429) {
					const retryAfterSeconds = parseRetryAfter(response.headers.get('Retry-After'));
					await response.body?.cancel().catch(() => undefined);
					throw new SpotifyPlaylistFailure('rate-limit', retryAfterSeconds);
				}
				if (!response.ok) {
					const category: SpotifyPlaylistFailureCategory =
						response.status === 401
							? 'authentication'
							: response.status === 403 && options.inaccessible
								? 'inaccessible'
								: response.status === 403
									? 'authentication'
									: response.status === 404 && options.notFound
										? 'not-found'
										: response.status >= 500
											? 'upstream'
											: 'request-rejected';
					await response.body?.cancel().catch(() => undefined);
					throw new SpotifyPlaylistFailure(category);
				}
				if (!options.json) {
					await response.body?.cancel().catch(() => undefined);
					return null;
				}
				try {
					return await response.json();
				} catch (cause) {
					if (isAbortError(cause)) throw cause;
					throw new SpotifyPlaylistFailure('invalid-response');
				}
			},
			parentSignal
		);
	} catch (cause) {
		if (cause instanceof SpotifyPlaylistFailure || isAbortError(cause)) throw cause;
		if (cause instanceof RequestTimeoutError) throw new SpotifyPlaylistFailure('timeout');
		if (cause instanceof TypeError) throw new SpotifyPlaylistFailure('network');
		throw new SpotifyPlaylistFailure('invalid-response');
	}
};

const safeErrorResponse = (
	failure: SpotifyPlaylistFailure,
	mutationStarted: boolean,
	linkedPlaylistId?: string,
	creationOutcomeUnknown = false
) => {
	if (creationOutcomeUnknown) {
		return json({ error: 'playlist_creation_unknown' }, { status: 503 });
	}
	if (failure.category === 'rate-limit') {
		const retryAfterSeconds = failure.retryAfterSeconds ?? 1;
		return json(
			{
				error: 'spotify_rate_limited',
				retryAfterSeconds,
				...(mutationStarted ? { incomplete: true } : {}),
				...(mutationStarted && linkedPlaylistId && isSpotifyPlaylistId(linkedPlaylistId)
					? { playlistId: linkedPlaylistId, url: spotifyPlaylistUrl(linkedPlaylistId) }
					: {})
			},
			{ status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } }
		);
	}
	if (failure.category === 'authentication') {
		return json(
			{
				error: 'spotify_authentication',
				...(mutationStarted ? { incomplete: true } : {}),
				...(mutationStarted && linkedPlaylistId && isSpotifyPlaylistId(linkedPlaylistId)
					? { playlistId: linkedPlaylistId, url: spotifyPlaylistUrl(linkedPlaylistId) }
					: {})
			},
			{ status: 401 }
		);
	}
	if (failure.category === 'ownership')
		return json({ error: 'playlist_not_owned' }, { status: 403 });
	if (failure.category === 'not-found') {
		return json(
			{
				error: 'playlist_not_found',
				...(mutationStarted ? { incomplete: true } : {}),
				...(mutationStarted && linkedPlaylistId && isSpotifyPlaylistId(linkedPlaylistId)
					? { playlistId: linkedPlaylistId, url: spotifyPlaylistUrl(linkedPlaylistId) }
					: {})
			},
			{ status: 404 }
		);
	}
	if (failure.category === 'inaccessible') {
		return json({ error: 'playlist_inaccessible' }, { status: 403 });
	}
	if (failure.category === 'stale-preview') {
		return json({ error: 'playlist_changed_since_preview' }, { status: 409 });
	}
	if (failure.category === 'stale-sync') {
		return json({ error: 'playlist_changed_since_sync' }, { status: 409 });
	}
	if (failure.category === 'request-rejected' && !mutationStarted) {
		return json({ error: 'invalid_request' }, { status: 400 });
	}
	if (mutationStarted) {
		return json(
			{
				error: 'playlist_sync_incomplete',
				incomplete: true,
				...(linkedPlaylistId && isSpotifyPlaylistId(linkedPlaylistId)
					? { playlistId: linkedPlaylistId, url: spotifyPlaylistUrl(linkedPlaylistId) }
					: {})
			},
			{ status: 503 }
		);
	}
	return json({ error: 'spotify_unavailable' }, { status: 503 });
};

const verifyOwnership = async (
	event: Parameters<RequestHandler>[0],
	headers: Record<string, string>,
	userId: string,
	playlistId: string,
	signal: AbortSignal
) => {
	const playlistValue = await requestSpotify(
		event.fetch,
		`https://api.spotify.com/v1/playlists/${playlistId}?fields=id,owner(id)`,
		{ headers },
		signal,
		{ json: true, notFound: true, inaccessible: true }
	);
	if (
		!isRecord(playlistValue) ||
		playlistValue.id !== playlistId ||
		!isRecord(playlistValue.owner) ||
		typeof playlistValue.owner.id !== 'string'
	) {
		throw new SpotifyPlaylistFailure('invalid-response');
	}
	if (playlistValue.owner.id !== userId) throw new SpotifyPlaylistFailure('ownership');
};

const readPlaylistMetadata = async (
	event: Parameters<RequestHandler>[0],
	headers: Record<string, string>,
	userId: string,
	playlistId: string,
	signal: AbortSignal
) => {
	const playlistValue = await requestSpotify(
		event.fetch,
		`https://api.spotify.com/v1/playlists/${playlistId}?fields=id,owner(id),snapshot_id,name,description,public`,
		{ headers },
		signal,
		{ json: true, notFound: true, inaccessible: true }
	);
	if (
		!isRecord(playlistValue) ||
		playlistValue.id !== playlistId ||
		!isRecord(playlistValue.owner) ||
		typeof playlistValue.owner.id !== 'string' ||
		typeof playlistValue.snapshot_id !== 'string' ||
		playlistValue.snapshot_id.length === 0 ||
		playlistValue.snapshot_id.length > 500 ||
		typeof playlistValue.name !== 'string' ||
		playlistValue.name.length > 100 ||
		typeof playlistValue.description !== 'string' ||
		playlistValue.description.length > 300 ||
		typeof playlistValue.public !== 'boolean'
	) {
		throw new SpotifyPlaylistFailure('invalid-response');
	}
	if (playlistValue.owner.id !== userId) throw new SpotifyPlaylistFailure('ownership');
	return {
		playlistId,
		snapshotId: playlistValue.snapshot_id,
		name: playlistValue.name,
		description: playlistValue.description,
		public: playlistValue.public
	};
};

const readOwnedPlaylistSnapshot = async (
	event: Parameters<RequestHandler>[0],
	headers: Record<string, string>,
	userId: string,
	playlistId: string,
	signal: AbortSignal
) => {
	const value = await requestSpotify(
		event.fetch,
		`https://api.spotify.com/v1/playlists/${playlistId}?fields=id,owner(id),snapshot_id,name,description,public`,
		{ headers },
		signal,
		{ json: true, notFound: true, inaccessible: true }
	);
	if (
		!isRecord(value) ||
		value.id !== playlistId ||
		!isRecord(value.owner) ||
		typeof value.owner.id !== 'string' ||
		typeof value.snapshot_id !== 'string' ||
		!SAFE_SNAPSHOT_ID.test(value.snapshot_id) ||
		typeof value.name !== 'string' ||
		value.name.length > 100 ||
		typeof value.description !== 'string' ||
		value.description.length > 300 ||
		typeof value.public !== 'boolean'
	) {
		throw new SpotifyPlaylistFailure('invalid-response');
	}
	if (value.owner.id !== userId) throw new SpotifyPlaylistFailure('ownership');
	return {
		snapshotId: value.snapshot_id,
		name: value.name,
		description: value.description,
		public: value.public
	};
};

const validatedMutationSnapshot = (value: unknown) => {
	if (
		!isRecord(value) ||
		typeof value.snapshot_id !== 'string' ||
		!SAFE_SNAPSHOT_ID.test(value.snapshot_id)
	) {
		throw new SpotifyPlaylistFailure('invalid-response');
	}
	return value.snapshot_id;
};

const readPlaylistItems = async (
	event: Parameters<RequestHandler>[0],
	headers: Record<string, string>,
	playlistId: string,
	signal: AbortSignal
) => {
	const items: (string | null)[] = [];
	let expectedTotal: number | undefined;
	for (let offset = 0, page = 0; page < 100; page += 1) {
		const pageValue = await requestSpotify(
			event.fetch,
			`https://api.spotify.com/v1/playlists/${playlistId}/items?fields=items(is_local,item(type,uri,is_local)),total&limit=100&offset=${offset}`,
			{ headers },
			signal,
			{ json: true, notFound: true, inaccessible: true }
		);
		if (
			!isRecord(pageValue) ||
			!Number.isSafeInteger(pageValue.total) ||
			(pageValue.total as number) < 0 ||
			(pageValue.total as number) > SPOTIFY_PLAYLIST_MAX_TRACKS ||
			!Array.isArray(pageValue.items) ||
			pageValue.items.length > 100
		) {
			throw new SpotifyPlaylistFailure('invalid-response');
		}
		const total = pageValue.total as number;
		if (expectedTotal === undefined) expectedTotal = total;
		if (total !== expectedTotal || items.length + pageValue.items.length > total) {
			throw new SpotifyPlaylistFailure('invalid-response');
		}
		for (const item of pageValue.items) items.push(spotifyPlaylistItemTrackUri(item));
		if (items.length === total) return items;
		if (pageValue.items.length === 0) throw new SpotifyPlaylistFailure('invalid-response');
		offset = items.length;
	}
	throw new SpotifyPlaylistFailure('invalid-response');
};

const readOwnedPlaylistState = async (
	event: Parameters<RequestHandler>[0],
	headers: Record<string, string>,
	userId: string,
	playlistId: string,
	signal: AbortSignal
) => {
	await verifyOwnership(event, headers, userId, playlistId, signal);
	const metadata = await readPlaylistMetadata(event, headers, userId, playlistId, signal);
	const items = await readPlaylistItems(event, headers, playlistId, signal);
	return { ...metadata, items };
};

export type MissingTrackRecoveryGuard = {
	verifyCurrent: (content: string, complete: boolean) => Promise<boolean>;
	beforeAppend: (expectedContent: string) => Promise<void>;
	confirmed: () => Promise<void>;
	cancelledBeforeWrite: () => Promise<void>;
};

export const _handlePlaylistRequest = async (
	event: Parameters<RequestHandler>[0],
	signal: AbortSignal,
	background?: { token: string; owner: string },
	beforeMutation?: () => Promise<void>,
	recovery?: MissingTrackRecoveryGuard
) => {
	let payload: PlaylistRequest;
	try {
		payload = await _parseRequest(event.request, signal);
	} catch (cause) {
		if (isAbortError(cause)) return safeErrorResponse(new SpotifyPlaylistFailure('timeout'), false);
		return safeErrorResponse(
			cause instanceof SpotifyPlaylistFailure
				? cause
				: new SpotifyPlaylistFailure('request-rejected'),
			false
		);
	}

	let token: string | null;
	try {
		token = background?.token ?? (await getAccessToken(event));
	} catch {
		return safeErrorResponse(new SpotifyPlaylistFailure('authentication'), false);
	}
	if (!token) return safeErrorResponse(new SpotifyPlaylistFailure('authentication'), false);
	const headers = {
		Accept: 'application/json',
		'Content-Type': 'application/json',
		Authorization: `Bearer ${token}`
	};
	let mutationStarted = false;
	let creationDispatched = false;
	let linkedPlaylistId = 'playlistId' in payload ? payload.playlistId : undefined;

	try {
		const profileValue = await requestSpotify(
			event.fetch,
			'https://api.spotify.com/v1/me',
			{ headers },
			signal,
			{ json: true }
		);
		if (!isRecord(profileValue) || typeof profileValue.id !== 'string' || !profileValue.id) {
			throw new SpotifyPlaylistFailure('invalid-response');
		}
		const userId = profileValue.id;
		if (background && userId !== background.owner) throw new SpotifyPlaylistFailure('ownership');

		if (payload.operation === 'verify') {
			const current = await readPlaylistMetadata(
				event,
				headers,
				userId,
				payload.playlistId,
				signal
			);
			return json({
				playlistId: payload.playlistId,
				url: spotifyPlaylistUrl(payload.playlistId),
				public: current.public,
				mode: 'verified'
			});
		}
		if (payload.operation === 'preview') {
			const current = await readOwnedPlaylistState(
				event,
				headers,
				userId,
				payload.playlistId,
				signal
			);
			const preview = compareSpotifyPlaylist(current, payload);
			return json({
				playlistId: payload.playlistId,
				mode: 'preview',
				previewFingerprint: fingerprintSpotifyPlaylistPreview(current, payload),
				stateFingerprint: fingerprintSpotifyPlaylist(current),
				snapshotId: current.snapshotId,
				...preview
			});
		}
		if (payload.operation === 'add-missing') {
			if (background || !recovery)
				return json({ error: 'playlist_recovery_unavailable' }, { status: 409 });
			const playlistId = payload.playlistId;
			const current = await readOwnedPlaylistState(event, headers, userId, playlistId, signal);
			if (fingerprintSpotifyPlaylistPreview(current, payload) !== payload.previewFingerprint)
				throw new SpotifyPlaylistFailure('stale-preview');
			const contentFingerprint = (items: (string | null)[]) =>
				fingerprintSpotifyPlaylist({ ...current, items, snapshotId: '' });
			const metadataMatches = (state: Pick<typeof current, 'name' | 'description' | 'public'>) =>
				state.name === current.name &&
				state.description === current.description &&
				state.public === current.public;
			const observed = new Set(current.items);
			const wanted = new Set(payload.tracks);
			if (
				!current.items.length ||
				observed.size !== current.items.length ||
				current.items.some((uri) => uri === null || !wanted.has(uri))
			)
				return json({ error: 'playlist_recovery_selection_mismatch' }, { status: 409 });

			const verifyCurrentSnapshot = async () => {
				const latest = await readOwnedPlaylistSnapshot(event, headers, userId, playlistId, signal);
				if (!metadataMatches(latest) || latest.snapshotId !== current.snapshotId)
					throw new SpotifyPlaylistFailure('stale-preview');
			};
			const missing = payload.tracks.filter((uri) => !observed.has(uri));
			await verifyCurrentSnapshot();
			if (!(await recovery.verifyCurrent(contentFingerprint(current.items), !missing.length)))
				return json({ error: 'playlist_recovery_blocked' }, { status: 409 });

			const batch = missing.slice(0, 100);
			if (!batch.length)
				return json({
					mode: 'missing-added',
					playlistId,
					added: 0,
					totalTrackCount: current.items.length
				});
			const expected = [...current.items, ...batch];
			await recovery.beforeAppend(contentFingerprint(expected));
			try {
				await verifyCurrentSnapshot();
			} catch (cause) {
				await recovery.cancelledBeforeWrite();
				throw cause;
			}
			mutationStarted = true;
			try {
				validatedMutationSnapshot(
					await requestSpotify(
						event.fetch,
						`https://api.spotify.com/v1/playlists/${playlistId}/items`,
						{ method: 'POST', headers, body: JSON.stringify({ uris: batch }) },
						signal,
						{ json: true, notFound: true }
					)
				);
			} catch (cause) {
				if (
					cause instanceof SpotifyPlaylistFailure &&
					['authentication', 'rate-limit', 'not-found'].includes(cause.category)
				)
					await recovery.cancelledBeforeWrite();
				throw cause;
			}
			for (let attempt = 0; attempt < 3; attempt += 1) {
				const before = await readOwnedPlaylistSnapshot(event, headers, userId, playlistId, signal);
				if (!metadataMatches(before)) break;
				const items = await readPlaylistItems(event, headers, playlistId, signal);
				const after = await readOwnedPlaylistSnapshot(event, headers, userId, playlistId, signal);
				if (!metadataMatches(after)) break;
				if (before.snapshotId === after.snapshotId) {
					if (
						items.length > expected.length ||
						!items.every((uri, index) => uri === expected[index])
					)
						break;
					if (items.length === expected.length) {
						await recovery.confirmed();
						return json({
							mode: 'missing-added',
							playlistId,
							added: batch.length,
							totalTrackCount: items.length,
							...(missing.length > batch.length
								? {
										nextPreviewFingerprint: fingerprintSpotifyPlaylistPreview(
											{ ...current, items, snapshotId: after.snapshotId },
											payload
										)
									}
								: {})
						});
					}
				}
				if (attempt < 2) await abortableDelay(1500, signal);
			}
			throw new SpotifyPlaylistFailure('stale-sync');
		}
		if (payload.operation === 'create') {
			await beforeMutation?.();
			creationDispatched = true;
			const createdValue = await requestSpotify(
				event.fetch,
				'https://api.spotify.com/v1/me/playlists',
				{
					method: 'POST',
					headers,
					body: JSON.stringify({
						name: payload.name,
						description: payload.description,
						public: payload.public
					})
				},
				signal,
				{ json: true }
			);
			if (!isRecord(createdValue) || !isSpotifyPlaylistId(createdValue.id)) {
				throw new SpotifyPlaylistFailure('invalid-response');
			}
			linkedPlaylistId = createdValue.id;
			return json({
				playlistId: linkedPlaylistId,
				url: spotifyPlaylistUrl(linkedPlaylistId),
				mode: 'created',
				trackCount: 0
			});
		}
		if (payload.operation === 'settle') {
			// Snapshot adoption is an explicit manual recovery, never a worker retry.
			if (background && payload.recoverSnapshot)
				throw new SpotifyPlaylistFailure('request-rejected');
			const current = await readOwnedPlaylistSnapshot(
				event,
				headers,
				userId,
				payload.playlistId,
				signal
			);
			const mismatches: string[] = [];
			let observedDescription = current.description;
			if (current.snapshotId !== payload.expectedSnapshotId && !payload.recoverSnapshot)
				mismatches.push('snapshot');
			if (current.name !== payload.name) mismatches.push('title');
			if (!spotifyPlaylistDescriptionMatches(current.description, payload.description))
				mismatches.push('description');
			if (current.public !== payload.public) mismatches.push('visibility');
			if (payload.expectedTracks && mismatches.length === 0) {
				// A different version may be adopted only by explicit manual recovery
				// with the complete exact ordered prefix and a stable metadata fence.
				const items = await readPlaylistItems(event, headers, payload.playlistId, signal);
				if (
					items.length !== payload.expectedTracks.length ||
					items.some((uri, index) => uri !== payload.expectedTracks![index])
				)
					mismatches.push('tracks');
				const after = await readOwnedPlaylistSnapshot(
					event,
					headers,
					userId,
					payload.playlistId,
					signal
				);
				if (after.snapshotId !== current.snapshotId) mismatches.push('snapshot');
				if (after.name !== current.name) mismatches.push('title');
				if (after.description !== current.description) {
					mismatches.push('description');
					observedDescription = after.description;
				}
				if (after.public !== current.public) mismatches.push('visibility');
			}
			if (mismatches.length > 0) {
				// A mismatching read alone cannot distinguish propagation from an external edit.
				return json(
					{
						error: 'playlist_settling',
						retryAfterSeconds: 5,
						mismatches: [...new Set(mismatches)],
						...(mismatches.includes('description')
							? {
									descriptionDiagnostic: {
										requested: payload.description,
										observed: observedDescription
									}
								}
							: {})
					},
					{ status: 409, headers: { 'Retry-After': '5' } }
				);
			}
			return json({
				mode: 'settled',
				playlistId: payload.playlistId,
				snapshotId: current.snapshotId,
				...(payload.recoverSnapshot ? { acknowledgedPrefixVerified: true } : {})
			});
		}
		if (payload.operation === 'append') {
			const currentSnapshot = await readOwnedPlaylistSnapshot(
				event,
				headers,
				userId,
				payload.playlistId,
				signal
			);
			if (
				currentSnapshot.snapshotId !== payload.expectedSnapshotId ||
				currentSnapshot.name !== payload.name ||
				!spotifyPlaylistDescriptionMatches(currentSnapshot.description, payload.description) ||
				currentSnapshot.public !== payload.public
			) {
				throw new SpotifyPlaylistFailure('stale-sync');
			}
			await beforeMutation?.();
			mutationStarted = true;
			const mutation = await requestSpotify(
				event.fetch,
				`https://api.spotify.com/v1/playlists/${payload.playlistId}/items`,
				{
					method: 'POST',
					headers,
					body: JSON.stringify({ uris: payload.tracks })
				},
				signal,
				{ json: true, notFound: true }
			);
			const snapshotId = validatedMutationSnapshot(mutation);
			return json({
				playlistId: payload.playlistId,
				mode: 'batch',
				operationId: payload.operationId,
				targetFingerprint: payload.targetFingerprint,
				confirmedPosition: payload.position + payload.tracks.length,
				totalTrackCount: payload.totalTrackCount,
				snapshotId
			});
		}
		if (payload.operation === 'apply-batch') {
			const current = await readOwnedPlaylistState(
				event,
				headers,
				userId,
				payload.playlistId,
				signal
			);
			if (fingerprintSpotifyPlaylistPreview(current, payload) !== payload.previewFingerprint) {
				throw new SpotifyPlaylistFailure('stale-preview');
			}
			await beforeMutation?.();
			mutationStarted = true;
			await requestSpotify(
				event.fetch,
				`https://api.spotify.com/v1/playlists/${payload.playlistId}`,
				{
					method: 'PUT',
					headers,
					body: JSON.stringify({
						name: payload.name,
						description: payload.description,
						public: payload.public
					})
				},
				signal,
				{ notFound: true }
			);
			await beforeMutation?.();
			const replacement = await requestSpotify(
				event.fetch,
				`https://api.spotify.com/v1/playlists/${payload.playlistId}/items`,
				{
					method: 'PUT',
					headers,
					body: JSON.stringify({ uris: payload.tracks.slice(0, 100) })
				},
				signal,
				{ json: true, notFound: true }
			);
			const snapshotId = validatedMutationSnapshot(replacement);
			return json({
				playlistId: payload.playlistId,
				url: spotifyPlaylistUrl(payload.playlistId),
				mode: 'batch',
				confirmedPosition: Math.min(100, payload.tracks.length),
				totalTrackCount: payload.tracks.length,
				snapshotId
			});
		}
		throw new SpotifyPlaylistFailure('request-rejected');
	} catch (cause) {
		const failure =
			cause instanceof SpotifyPlaylistFailure
				? cause
				: new SpotifyPlaylistFailure(isAbortError(cause) ? 'network' : 'invalid-response');
		const creationOutcomeUnknown =
			creationDispatched &&
			!linkedPlaylistId &&
			['upstream', 'invalid-response', 'network', 'timeout'].includes(failure.category);
		return safeErrorResponse(failure, mutationStarted, linkedPlaylistId, creationOutcomeUnknown);
	}
};

export const POST: RequestHandler = async (event) => {
	const scope = createAbortScope(event.request.signal, SPOTIFY_PLAYLIST_ROUTE_TIMEOUT_MS);
	try {
		const { coordinateManualPlaylistRequest } =
			await import('$lib/utils/catalog-playlist-automation.server');
		return await coordinateManualPlaylistRequest(event, scope.signal, (guard, recovery) =>
			_handlePlaylistRequest(event, scope.signal, undefined, guard, recovery)
		);
	} catch {
		return json({ error: 'playlist_coordination_unavailable' }, { status: 503 });
	} finally {
		scope.cleanup();
	}
};
