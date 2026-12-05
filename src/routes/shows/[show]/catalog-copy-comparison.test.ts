import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadCloudCopy } from '$lib/utils/catalog-cloud.client';
import { loadCatalogProgress } from '$lib/utils/catalog-progress.client';
import { copyComparisonIsCurrent, readCopyComparison } from '$lib/utils/catalog-copy-comparison';
import type { CatalogProgress } from '$lib/utils/catalog-scan';

const source = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8')
	.split('<script lang="ts">')[1]
	.split('</script>')[0];
const script = ts.createSourceFile('catalogue.ts', source, ts.ScriptTarget.ESNext, true);
const names = new Set([
	'closeCopyComparison',
	'toggleCopyComparison',
	'readComparisonBrowser',
	'refreshCopyComparison',
	'matchesComparison',
	'checkCopyComparison',
	'refreshCloudProgress',
	'useCloudCopy',
	'uploadBrowserCopy'
]);
// Exercise the page's actual click handlers and its scheduled/focus refresh entry point.
const code = ts.transpile(
	script.statements
		.filter(
			(statement) =>
				ts.isVariableStatement(statement) &&
				statement.declarationList.declarations.some(
					({ name }) => ts.isIdentifier(name) && names.has(name.text)
				)
		)
		.map((statement) => statement.getText())
		.join('\n')
);

function harness() {
	const browser: CatalogProgress = {
		showAlias: 'fixture-show',
		schemaVersion: 2,
		matcherVersion: 1,
		updatedAt: Date.now(),
		episodes: {},
		playlist: { title: 'Browser title', description: '', public: true }
	};
	let remote = {
		version: 'cloud-1',
		progress: { ...browser, playlist: { ...browser.playlist, title: 'Cloud title' } }
	};
	let cloudStatus = 200;
	const request = vi.fn(async () => new Response(JSON.stringify(remote), { status: cloudStatus }));
	vi.stubGlobal('fetch', request);
	const writes = vi.fn();
	const transaction = {
		objectStore: () => ({
			put: writes,
			delete: writes,
			get: () => {
				const read = { result: structuredClone(browser) } as IDBRequest;
				queueMicrotask(() => {
					read.onsuccess?.(new Event('success'));
					transaction.oncomplete?.(new Event('complete'));
				});
				return read;
			}
		}),
		oncomplete: undefined as ((event: Event) => void) | undefined
	};
	const open = () => {
		const read = {
			result: { transaction: transact, close: vi.fn(), createObjectStore: writes }
		} as unknown as IDBOpenDBRequest;
		queueMicrotask(() => read.onsuccess?.(new Event('success')));
		return read;
	};
	const transact = vi.fn(() => transaction);
	vi.stubGlobal('indexedDB', { open });
	vi.stubGlobal('localStorage', { setItem: writes, removeItem: writes, clear: writes });
	const normalSync = vi.fn();
	const save = vi.fn();
	const page = vm.createContext({
		activeShowAlias: browser.showAlias,
		destroyed: false,
		cloudBusy: false,
		scanning: false,
		progressTransferBusy: false,
		cloudState: 'conflict',
		cloudCopy: remote,
		comparisonBlocked: false,
		window: { confirm: () => true },
		cloudVersion: 'conflict-version',
		comparisonOpen: false,
		comparisonBusy: false,
		comparisonRequest: 0,
		comparisonRevision: 0,
		comparisonStale: false,
		comparisonResult: undefined,
		localProgressRevision: 0,
		document: { visibilityState: 'visible' },
		// If normal refresh accidentally runs while the preview is open, catch any attempt to sync.
		data: { user: { id: 'fixture-user' } },
		cloudSyncAvailable: () => true,
		restored: true,
		persistenceAvailable: true,
		lastCloudCheckAt: 0,
		cloudWriter: { flush: normalSync, discardPending: vi.fn() },
		snapshotWriter: { flush: normalSync },
		saveCatalogProgress: save,
		saveCloudCopy: save,
		showGeneration: 1,
		initializeCloud: normalSync,
		currentProgressSnapshot: () => structuredClone(browser),
		loadCloudCopy,
		loadCatalogProgress,
		copyComparisonIsCurrent,
		readCopyComparison
	});
	vm.runInContext(
		code +
			'\nglobalThis.toggle = toggleCopyComparison; globalThis.refresh = refreshCloudProgress; globalThis.useCloud = useCloudCopy; globalThis.useBrowser = uploadBrowserCopy;',
		page
	);
	return {
		page,
		request,
		transact,
		writes,
		normalSync,
		save,
		changeVersion: () => {
			remote = { ...remote, version: 'cloud-2' };
		},
		failCloudRead: () => {
			cloudStatus = 503;
		}
	};
}

afterEach(() => vi.unstubAllGlobals());

describe('catalogue conflict preview actions', () => {
	it('opens, checks staleness and closes using only a cloud GET and readonly IndexedDB', async () => {
		const { page, request, transact, writes, normalSync, changeVersion } = harness();
		await page.toggle();
		expect(page.comparisonResult).toMatchObject({
			status: 'ready',
			comparison: {
				settings: [{ label: 'Playlist title', browser: 'Browser title', cloud: 'Cloud title' }]
			}
		});
		changeVersion();
		await page.refresh();
		expect(page.comparisonStale).toBe(true);
		const callsBeforeClose = request.mock.calls.length;
		await page.toggle();
		expect(page.comparisonOpen).toBe(false);
		expect(page.comparisonResult).toBeUndefined();
		expect(page.cloudState).toBe('conflict');
		expect(page.cloudVersion).toBe('conflict-version');
		expect(request.mock.calls).toHaveLength(callsBeforeClose);
		expect(request.mock.calls).toEqual(
			Array(2).fill([
				'/api/catalog-progress/fixture-show',
				{ method: 'GET', cache: 'no-store', credentials: 'same-origin' }
			])
		);
		expect(transact.mock.calls).toEqual(Array(2).fill(['catalog-progress', 'readonly']));
		expect(writes).not.toHaveBeenCalled();
		expect(normalSync).not.toHaveBeenCalled();
	});

	it('shows a cloud read failure rather than a match and leaves the conflict intact', async () => {
		const { page, failCloudRead, writes } = harness();
		failCloudRead();
		await page.toggle();
		expect(page.comparisonResult).toEqual({
			status: 'error',
			message: 'The cloud copy could not be loaded. Refresh to try again.'
		});
		expect(page.cloudState).toBe('conflict');
		expect(writes).not.toHaveBeenCalled();
	});

	it.each(['useCloud', 'useBrowser'])(
		'rejects a stale preview at %s before the next background check',
		async (action) => {
			const { page, changeVersion, save } = harness();
			await page.toggle();
			changeVersion();
			await page[action]();
			expect(page.comparisonStale).toBe(true);
			expect(page.cloudState).toBe('conflict');
			expect(save).not.toHaveBeenCalled();
		}
	);

	it('discards the read result when the preview closes before it arrives', async () => {
		const { page, request, writes } = harness();
		let finish!: (response: Response) => void;
		request.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				})
		);
		const opening = page.toggle();
		await page.toggle();
		finish(new Response('{}', { status: 503 }));
		await opening;
		expect(page.comparisonOpen).toBe(false);
		expect(page.comparisonResult).toBeUndefined();
		expect(writes).not.toHaveBeenCalled();
	});
});
