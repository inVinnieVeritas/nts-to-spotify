import { describe, expect, it, vi } from 'vitest';
import { getNTSEpisodeTracklist, getNTSShowArtwork, getNTSShowCatalog } from './nts.server';
import { load } from '../../routes/shows/[show]/+page.server';
import { ntsUrlToRouteUrl, routeParamsToNtsUrl } from './nts';

const response = (value: unknown) =>
	new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });

describe('pop.soil NTS rename', () => {
	it('opens both URLs with the original saved catalogue key and fetches from the new NTS slug', async () => {
		const oldSlug = 'lyra-pramuk';
		const newSlug = 'alif-hilal-presents-popsoil';
		const source = `https://www.nts.live/api/v2/shows/${newSlug}`;
		const title = 'Alif Hilal presents: pop.soil';
		const episode = 'historical-episode';
		const cover = 'https://media.ntslive.co.uk/crop/770x770/official.jpg';
		const request = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === source)
				return response({ name: title, description: '', media: { picture_large: cover } });
			if (url === `${source}/episodes/${episode}/tracklist`)
				return response({ results: [{ artist: 'Artist', title: 'Track' }] });
			if (url === `${source}/episodes?offset=0&limit=12`)
				return response({ metadata: { resultset: { count: 13 } }, results: [] });
			if (url === `${source}/episodes?offset=12&limit=12`)
				return response({
					results: [{ episode_alias: episode, name: title, broadcast: '2025-01-14' }]
				});
			return new Response(null, { status: 404 });
		});
		for (const show of [oldSlug, newSlug]) {
			const result = await load({ params: { show }, fetch: request } as never);
			expect(result).toMatchObject({
				showAlias: oldSlug,
				name: title,
				episodes: [{ episodeAlias: episode }]
			});
		}
		expect(await getNTSShowArtwork(oldSlug, request)).toBe(cover);
		expect(await getNTSEpisodeTracklist(oldSlug, episode, request)).toEqual([
			{ artist: 'Artist', title: 'Track' }
		]);
		expect(routeParamsToNtsUrl(oldSlug, episode)).toBe(
			`https://nts.live/shows/${newSlug}/episodes/${episode}`
		);
		expect(ntsUrlToRouteUrl(`https://www.nts.live/shows/${newSlug}`)).toBe(`/shows/${newSlug}`);
	});
});

describe('NTS catalogue artwork boundary', () => {
	it('keeps official artwork and omits unapproved artwork before returning the catalogue', async () => {
		const request = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes('/episodes?')) {
				return response({
					metadata: { resultset: { count: 2 } },
					results: [
						{
							episode_alias: 'official',
							name: 'Official',
							broadcast: '2026-01-01T00:00:00.000Z',
							media: {
								picture_medium_large: 'https://media.ntslive.co.uk/crop/770x770/official.jpg'
							},
							genres: []
						},
						{
							episode_alias: 'unapproved',
							name: 'Unapproved',
							broadcast: '2026-02-01T00:00:00.000Z',
							media: { picture_medium_large: 'https://images.example.test/show.jpg' },
							genres: []
						}
					]
				});
			}
			return response({
				name: 'Show',
				description: 'Description',
				media: { picture_large: 'https://127.0.0.1/crop/770x770/private.jpg' }
			});
		}) as typeof fetch;

		const catalog = await getNTSShowCatalog('show', request);
		expect(catalog.cover).toBe('');
		expect(catalog.episodes.map(({ cover }) => cover)).toEqual([
			'https://media.ntslive.co.uk/crop/770x770/official.jpg',
			''
		]);
	});
});
