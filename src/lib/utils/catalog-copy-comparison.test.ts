import { describe, expect, it } from 'vitest';
import {
	compareCatalogCopies,
	copyComparisonIsCurrent,
	readCopyComparison
} from './catalog-copy-comparison';
import { emptyCatalogScanTiming } from './catalog-scan-session';
import type { CatalogProgress, EpisodeState, ReviewTrack } from './catalog-scan';

const match = (n: string) => ({
	artist: 'Spotify artist',
	title: 'Spotify title',
	uri: `spotify:track:${n.repeat(22)}` as const,
	href: `https://open.spotify.com/track/${n.repeat(22)}`
});
const snapshot = (alias = 'episode-1'): CatalogProgress => {
	const matches = [match('A'), match('B')];
	const track: ReviewTrack = {
		artist: 'NTS artist',
		title: 'NTS title',
		matches,
		checked: true,
		selectedMatch: matches[0].uri,
		confident: true,
		fallback: false
	};
	const episode: EpisodeState = {
		episodeAlias: alias,
		name: alias,
		broadcast: '2026-10-01T10:00:00Z',
		cover: '',
		genres: [],
		status: 'done',
		tracks: [track]
	};
	return {
		schemaVersion: 2,
		matcherVersion: 1,
		showAlias: 'fixture-show',
		updatedAt: Date.now(),
		episodes: { [alias]: episode },
		playlist: {
			title: 'Archive',
			description: 'Episode tracks',
			public: true,
			linkedPlaylistId: 'A'.repeat(22)
		}
	};
};

describe('compare browser and cloud copies', () => {
	it('explains changed selections, dismissals and corrected matches with equal scanned counts', async () => {
		const browser = snapshot();
		const cloud = structuredClone(browser);
		Object.assign(cloud.episodes['episode-1'].tracks[0], {
			dismissed: true,
			checked: false,
			selectedMatch: match('B').uri
		});
		const result = await readCopyComparison(
			browser,
			async () => ({ version: 'cloud-1', progress: cloud }),
			async () => browser
		);
		expect(result).toMatchObject({
			status: 'ready',
			comparison: {
				episodes: [],
				tracks: [
					{
						label: 'NTS title · NTS artist',
						changes: [
							{ label: 'Playlist selection', browser: 'Selected', cloud: 'Not selected' },
							{ label: 'Review status', browser: 'In review', cloud: 'Dismissed' },
							{
								label: 'Chosen Spotify match',
								browser: expect.stringContaining('A'.repeat(22)),
								cloud: expect.stringContaining('B'.repeat(22))
							}
						]
					}
				],
				incomplete: false
			}
		});
		expect(browser.episodes['episode-1'].tracks[0].checked).toBe(true);
		expect(cloud.episodes['episode-1'].tracks[0].dismissed).toBe(true);
	});

	it('shows each missing scanned episode when equal counts cover different episode IDs', () => {
		const { episodes } = compareCatalogCopies(snapshot(), snapshot('episode-2'));
		expect(episodes).toEqual([
			{
				label: 'episode-1 (2026-10-01)',
				changes: [{ label: 'Scan status', browser: 'Scanned', cloud: 'Not in this copy' }]
			},
			{
				label: 'episode-2 (2026-10-01)',
				changes: [{ label: 'Scan status', browser: 'Not in this copy', cloud: 'Scanned' }]
			}
		]);
	});

	it('finds no content changes for timestamp, scan timing and retry bookkeeping only', () => {
		const browser = snapshot();
		const cloud = structuredClone(browser);
		browser.updatedAt -= 50;
		browser.scanTiming = emptyCatalogScanTiming();
		browser.retry = { cooldownUntil: 0, pausedByRateLimit: false };
		browser.playlist.order = 'latest-first';
		browser.episodes['episode-1'].tracks[0].dismissed = false;
		expect(compareCatalogCopies(browser, cloud)).toEqual({
			episodes: [],
			tracks: [],
			settings: [],
			incomplete: false
		});
	});

	it('shows metadata-only changes to visibility, description and link as actual settings differences', () => {
		const browser = snapshot();
		const cloud = structuredClone(browser);
		cloud.playlist.public = false;
		cloud.playlist.description = 'Custom notes';
		delete cloud.playlist.linkedPlaylistId;
		expect(compareCatalogCopies(browser, cloud)).toMatchObject({
			episodes: [],
			tracks: [],
			settings: [
				{ label: 'Playlist description', browser: 'Episode tracks', cloud: 'Custom notes' },
				{ label: 'Visibility', browser: 'Public', cloud: 'Private' },
				{ label: 'Playlist link', browser: 'A'.repeat(22), cloud: 'Not linked' }
			]
		});
	});

	it('returns a plain error for malformed cloud data without surfacing stored data', async () => {
		const browser = snapshot();
		const cloud = { ...browser, episodes: {} };
		cloud.playlist = { ...cloud.playlist, public: 'private data' as unknown as boolean };
		const result = await readCopyComparison(
			browser,
			async () => ({ version: 'cloud-1', progress: cloud }),
			async () => browser
		);
		expect(result).toEqual({
			status: 'error',
			message: expect.stringContaining('could not be compared')
		});
		expect(JSON.stringify(result)).not.toContain('private data');
	});

	it('detects cloud revision changes, edits in this tab, and another tab saving a new browser copy', async () => {
		const browser = snapshot();
		const saved = structuredClone(browser);
		const cloud = { version: 'cloud-1', progress: structuredClone(browser) };
		const result = await readCopyComparison(
			browser,
			async () => cloud,
			async () => saved
		);
		if (result.status !== 'ready') throw new Error(result.message);
		expect(copyComparisonIsCurrent(result.stamp, browser, saved, cloud)).toBe(true);
		expect(
			copyComparisonIsCurrent(result.stamp, browser, saved, { ...cloud, version: 'cloud-2' })
		).toBe(false);
		saved.playlist.public = false;
		expect(copyComparisonIsCurrent(result.stamp, browser, saved, cloud)).toBe(false);
		saved.playlist.public = true;
		browser.episodes['episode-1'].tracks[0].checked = false;
		expect(copyComparisonIsCurrent(result.stamp, browser, saved, cloud)).toBe(false);
	});
});
