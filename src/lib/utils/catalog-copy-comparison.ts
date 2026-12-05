import { parseCatalogBackup, serializeCatalogBackup } from './catalog-backup';
import { portableProgressContent, type CloudCopy } from './catalog-cloud.client';
import {
	getCatalogExportUris,
	type CatalogProgress,
	type EpisodeState,
	type ReviewTrack
} from './catalog-scan';

type Difference =
	| { label: string; browser: string; cloud: string }
	| { label: string; browser?: never; cloud?: never };
type EpisodeDifference = { label: string; changes: Difference[] };
type TrackDifference = EpisodeDifference & { episode: string };
export type CopyComparison = {
	episodes: EpisodeDifference[];
	tracks: TrackDifference[];
	settings: Difference[];
	incomplete: boolean;
};

const json = JSON.stringify;
const episodeLabel = (episode: EpisodeState) =>
	`${episode.name || episode.episodeAlias} (${episode.broadcast.slice(0, 10)})`;
const statusLabel = (status: EpisodeState['status'] | undefined) =>
	status === undefined
		? 'Not in this copy'
		: {
				done: 'Scanned',
				pending: 'Pending',
				error: 'Failed',
				scanning: 'Scanning',
				'rate-limited': 'Waiting for Spotify'
			}[status];

const trackLabel = (track: ReviewTrack) =>
	[track.title, track.artist].filter(Boolean).join(' · ') || 'Unnamed track';
const matchLabel = (track?: ReviewTrack) => {
	const match = track?.matches.find(({ uri }) => uri === track.selectedMatch);
	if (!match) return 'None';
	// The track ID distinguishes releases with the same title and artist.
	return `${[match.title, match.artist].filter(Boolean).join(' · ') || 'Spotify track'} (${match.uri.split(':').at(-1)})`;
};
const selectionLabel = (track?: ReviewTrack) =>
	track ? (track.checked ? 'Selected' : 'Not selected') : 'Not in this copy';
const dismissalLabel = (track?: ReviewTrack) =>
	track ? (track.dismissed ? 'Dismissed' : 'In review') : 'Not in this copy';

function trackOccurrences(tracks: ReviewTrack[] = []) {
	const counts = new Map<string, number>();
	return new Map(
		tracks.map((track) => {
			const identity = json([track.artist, track.title]);
			const occurrence = (counts.get(identity) ?? 0) + 1;
			counts.set(identity, occurrence);
			return [json([identity, occurrence]), { track, occurrence }] as const;
		})
	);
}
const union = (left: Iterable<string>, right: Iterable<string>) => new Set([...left, ...right]);

export function compareCatalogCopies(
	browser: CatalogProgress,
	cloud: CatalogProgress
): CopyComparison {
	// Use the very same portable normalization as the conflict signature.
	const left = portableProgressContent(browser);
	const right = portableProgressContent(cloud);
	const result: CopyComparison = {
		episodes: [],
		tracks: [],
		settings: [],
		incomplete: left.showAlias !== right.showAlias || left.matcherVersion !== right.matcherVersion
	};
	const add = (rows: Difference[], label: string, browser: string, cloud: string) => {
		if (browser !== cloud) rows.push({ label, browser, cloud });
	};
	const differing = (rows: Difference[], label: string) => rows.push({ label });
	for (const alias of union(Object.keys(left.episodes), Object.keys(right.episodes))) {
		const a = Object.hasOwn(left.episodes, alias) ? left.episodes[alias] : undefined;
		const b = Object.hasOwn(right.episodes, alias) ? right.episodes[alias] : undefined;
		const episode = episodeLabel(a ?? b!);
		const changes: Difference[] = [];
		add(changes, 'Scan status', statusLabel(a?.status), statusLabel(b?.status));
		const aTracks = trackOccurrences(a?.tracks);
		const bTracks = trackOccurrences(b?.tracks);
		if (a && b) {
			add(changes, 'Episode title', a.name, b.name);
			add(changes, 'Broadcast date', a.broadcast, b.broadcast);
			if (json(a.genres) !== json(b.genres)) differing(changes, 'Genres');
			if (a.cover !== b.cover) differing(changes, 'Episode artwork');
			if (a.error !== b.error) differing(changes, 'Saved scan error');
			if (
				json([...aTracks.keys()].filter((id) => bTracks.has(id))) !==
				json([...bTracks.keys()].filter((id) => aTracks.has(id)))
			)
				differing(changes, 'Track order');
		}
		if (changes.length) result.episodes.push({ label: episode, changes });
		for (const key of union(aTracks.keys(), bTracks.keys())) {
			const one = aTracks.get(key);
			const two = bTracks.get(key);
			const aTrack = one?.track;
			const bTrack = two?.track;
			const changes: Difference[] = [];
			add(changes, 'Playlist selection', selectionLabel(aTrack), selectionLabel(bTrack));
			add(changes, 'Review status', dismissalLabel(aTrack), dismissalLabel(bTrack));
			if (aTrack?.selectedMatch !== bTrack?.selectedMatch)
				add(changes, 'Chosen Spotify match', matchLabel(aTrack), matchLabel(bTrack));
			if (aTrack && bTrack) {
				if (json(aTrack.matches) !== json(bTrack.matches)) differing(changes, 'Suggested matches');
				add(
					changes,
					'Match confidence',
					aTrack.confident ? 'Confident' : 'Needs review',
					bTrack.confident ? 'Confident' : 'Needs review'
				);
				add(
					changes,
					'Search type',
					aTrack.fallback ? 'Fallback' : 'Primary',
					bTrack.fallback ? 'Fallback' : 'Primary'
				);
			}
			if (changes.length) {
				const entry = one ?? two!;
				const label =
					trackLabel(entry.track) + (entry.occurrence > 1 ? ` (#${entry.occurrence})` : '');
				result.tracks.push({ label, episode, changes });
			}
		}
	}
	const a = left.playlist;
	const b = right.playlist;
	const rows = result.settings;
	add(rows, 'Playlist title', a.title, b.title);
	add(rows, 'Playlist description', a.description, b.description);
	add(rows, 'Visibility', a.public ? 'Public' : 'Private', b.public ? 'Public' : 'Private');
	add(
		rows,
		'Episode order',
		a.order === 'oldest-first' ? 'Oldest first' : 'Latest first',
		b.order === 'oldest-first' ? 'Oldest first' : 'Latest first'
	);
	add(
		rows,
		'Playlist link',
		a.linkedPlaylistId ?? 'Not linked',
		b.linkedPlaylistId ?? 'Not linked'
	);
	add(
		rows,
		'Playlist creation',
		a.creationPending ? 'Outcome pending' : 'No pending creation',
		b.creationPending ? 'Outcome pending' : 'No pending creation'
	);
	add(rows, 'Saved catalogue name', left.display?.showName ?? '', right.display?.showName ?? '');
	if (left.display?.showCover !== right.display?.showCover) differing(rows, 'Catalogue artwork');
	if (
		!result.episodes.length &&
		!result.tracks.length &&
		!rows.length &&
		json(getCatalogExportUris(Object.values(left.episodes), a.order)) !==
			json(getCatalogExportUris(Object.values(right.episodes), b.order))
	)
		differing(rows, 'Selected playlist track order');
	// Timestamps and cooldown bookkeeping do not change saved catalogue content.
	return result;
}

export type CopyComparisonStamp = {
	cloudVersion: string;
	browserContent: string;
	savedBrowser: string;
};

const browserStamp = (progress: CatalogProgress | null) =>
	progress ? json({ ...portableProgressContent(progress), updatedAt: progress.updatedAt }) : '';
const normalize = (progress: CatalogProgress, alias: string) =>
	parseCatalogBackup(serializeCatalogBackup(progress), alias).progress;

export type CopyComparisonResult =
	| { status: 'error'; message: string }
	| { status: 'ready'; stamp: CopyComparisonStamp; comparison: CopyComparison };

export const readCopyComparison = async (
	browser: CatalogProgress,
	readCloud: () => Promise<CloudCopy | null>,
	readSavedBrowser: () => Promise<CatalogProgress | null>
): Promise<CopyComparisonResult> => {
	const [remote, saved] = await Promise.allSettled([readCloud(), readSavedBrowser()]);
	if (remote.status !== 'fulfilled')
		return {
			status: 'error',
			message: 'The cloud copy could not be loaded. Refresh to try again.'
		};
	if (!remote.value) return { status: 'error', message: 'No cloud copy is available to compare.' };
	try {
		const { version, progress } = remote.value;
		if (typeof version !== 'string' || !version) throw new Error('Missing cloud version');
		const cloud = normalize(progress, browser.showAlias);
		if (saved.status !== 'fulfilled')
			return {
				status: 'error',
				message: 'The saved browser copy could not be checked. Refresh to try again.'
			};
		const comparison = compareCatalogCopies(normalize(browser, browser.showAlias), cloud);
		return {
			status: 'ready',
			comparison,
			stamp: {
				cloudVersion: version,
				browserContent: json(portableProgressContent(browser)),
				savedBrowser: browserStamp(saved.value)
			}
		};
	} catch {
		return {
			status: 'error',
			message: 'The copies could not be compared reliably. Refresh to try again.'
		};
	}
};

export const copyComparisonIsCurrent = (
	stamp: CopyComparisonStamp,
	browser: CatalogProgress,
	saved: CatalogProgress | null,
	cloud: CloudCopy | null
) =>
	cloud?.version === stamp.cloudVersion &&
	json(portableProgressContent(browser)) === stamp.browserContent &&
	browserStamp(saved) === stamp.savedBrowser;
