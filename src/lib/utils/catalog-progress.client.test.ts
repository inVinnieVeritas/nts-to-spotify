import { describe, expect, it, vi } from 'vitest';
import {
	CatalogPersistenceTimeoutError,
	coordinateCatalogProgressOperation,
	createLatestSnapshotWriter,
	deleteCatalogProgress,
	listCatalogProgress,
	loadCatalogProgress,
	saveCatalogProgress,
	updateCatalogProgress
} from './catalog-progress.client';
import type { CatalogProgress } from './catalog-scan';
import { captureCatalogProgress, reconcileEpisodesPreservingSaved } from './catalog-scan';

const progress: CatalogProgress = {
	schemaVersion: 2,
	matcherVersion: 1,
	showAlias: 'show',
	updatedAt: 1,
	episodes: {},
	playlist: { title: 'Title', description: 'Description', public: false },
	retry: { cooldownUntil: 0, pausedByRateLimit: false }
};

describe('catalogue IndexedDB deadlines', () => {
	it('aborts database creation on an existing-only read', async () => {
		const createObjectStore = vi.fn();
		const abort = vi.fn(() => request.onerror?.(new Event('error')));
		const request = {
			result: { createObjectStore },
			transaction: { abort },
			error: new DOMException('Aborted', 'AbortError')
		} as unknown as IDBOpenDBRequest;
		const factory = {
			open: () => {
				queueMicrotask(() =>
					request.onupgradeneeded?.(new Event('upgradeneeded') as IDBVersionChangeEvent)
				);
				return request;
			}
		} as unknown as IDBFactory;
		await expect(
			loadCatalogProgress('show', { factory, existingOnly: true })
		).rejects.toMatchObject({
			name: 'AbortError'
		});
		expect(abort).toHaveBeenCalledOnce();
		expect(createObjectStore).not.toHaveBeenCalled();
	});

	it('persists a snapshot containing an upstream-omitted saved boundary episode', async () => {
		const omitted = {
			episodeAlias: 'omitted-oldest',
			name: 'Omitted oldest',
			broadcast: '2025-01-01T00:00:00.000Z',
			cover: '',
			genres: [],
			status: 'done' as const,
			tracks: [
				{
					artist: 'Original artist',
					title: 'Original title',
					matches: [],
					selectedMatch: null,
					checked: false,
					confident: false,
					fallback: false,
					dismissed: true
				}
			]
		};
		const present = {
			...omitted,
			episodeAlias: 'present',
			name: 'Present',
			broadcast: '2026-01-01T00:00:00.000Z'
		};
		const saved = { ...progress, episodes: { [omitted.episodeAlias]: omitted, present } };
		const reconciled = reconcileEpisodesPreservingSaved([present], saved);
		const snapshot = captureCatalogProgress('show', reconciled, saved.playlist);
		const put = vi.fn();
		const transaction = {
			error: null,
			abort: vi.fn(),
			objectStore: () => ({ put })
		} as unknown as IDBTransaction;
		const database = {
			transaction: vi.fn(() => {
				queueMicrotask(() => transaction.oncomplete?.(new Event('complete')));
				return transaction;
			}),
			close: vi.fn()
		} as unknown as IDBDatabase;
		const openRequest = { result: database } as IDBOpenDBRequest;
		const factory = {
			open: vi.fn(() => {
				queueMicrotask(() => openRequest.onsuccess?.(new Event('success')));
				return openRequest;
			})
		} as unknown as IDBFactory;

		await saveCatalogProgress(snapshot, { factory, timeoutMs: 100 });
		expect(put).toHaveBeenCalledWith(
			expect.objectContaining({
				episodes: expect.objectContaining({
					'omitted-oldest': expect.objectContaining({
						status: 'done',
						tracks: [expect.objectContaining({ dismissed: true, checked: false })]
					}),
					present: expect.objectContaining({ status: 'done' })
				})
			})
		);
		expect(database.close).toHaveBeenCalledOnce();
	});

	it('rejects an IndexedDB open that never settles', async () => {
		vi.useFakeTimers();
		try {
			const factory = { open: vi.fn(() => ({})) } as unknown as IDBFactory;
			const loading = loadCatalogProgress('show', { factory, timeoutMs: 20 });
			const expectation = expect(loading).rejects.toBeInstanceOf(CatalogPersistenceTimeoutError);

			await vi.advanceTimersByTimeAsync(20);
			await expectation;
		} finally {
			vi.useRealTimers();
		}
	});

	it('aborts and rejects a write transaction that never completes', async () => {
		vi.useFakeTimers();
		try {
			const transaction = {
				error: null,
				abort: vi.fn(),
				objectStore: () => ({ put: vi.fn() })
			} as unknown as IDBTransaction;
			const database = {
				transaction: () => transaction,
				close: vi.fn()
			} as unknown as IDBDatabase;
			const openRequest = { result: database } as IDBOpenDBRequest;
			const factory = {
				open: vi.fn(() => {
					queueMicrotask(() => openRequest.onsuccess?.(new Event('success')));
					return openRequest;
				})
			} as unknown as IDBFactory;

			const saving = saveCatalogProgress(progress, { factory, timeoutMs: 20 });
			const expectation = expect(saving).rejects.toBeInstanceOf(CatalogPersistenceTimeoutError);
			await vi.advanceTimersByTimeAsync(20);

			await expectation;
			expect(transaction.abort).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});
});

const listedProgress = (showAlias: string, updatedAt: number): CatalogProgress => ({
	...progress,
	showAlias,
	updatedAt,
	display: { showName: `Show ${showAlias}` }
});

const listFactory = (values: unknown[]) => {
	const request = {} as IDBRequest<unknown[]>;
	const transaction = {
		error: null,
		abort: vi.fn(),
		objectStore: () => ({ getAll: () => request })
	} as unknown as IDBTransaction;
	const database = {
		transaction: vi.fn(() => transaction),
		close: vi.fn()
	} as unknown as IDBDatabase;
	const openRequest = { result: database } as IDBOpenDBRequest;
	const factory = {
		open: vi.fn(() => {
			queueMicrotask(() => {
				openRequest.onsuccess?.(new Event('success'));
				queueMicrotask(() => {
					Object.defineProperty(request, 'result', { value: values });
					request.onsuccess?.(new Event('success'));
					transaction.oncomplete?.(new Event('complete'));
				});
			});
			return openRequest;
		})
	} as unknown as IDBFactory;
	return { factory, database, request, transaction };
};

describe('catalogue progress listing', () => {
	it('rejects a listing database open that never settles', async () => {
		vi.useFakeTimers();
		try {
			const factory = { open: vi.fn(() => ({})) } as unknown as IDBFactory;
			const listing = listCatalogProgress({ factory, timeoutMs: 20 });
			const expectation = expect(listing).rejects.toBeInstanceOf(CatalogPersistenceTimeoutError);

			await vi.advanceTimersByTimeAsync(20);
			await expectation;
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		['zero', []],
		['one', [listedProgress('one', Date.UTC(2026, 0, 1))]],
		[
			'multiple',
			[listedProgress('older', Date.UTC(2026, 0, 1)), listedProgress('newer', Date.UTC(2026, 1, 1))]
		]
	])('lists %s valid records and sorts newest first', async (_label, values) => {
		const { factory, database } = listFactory(values);
		const result = await listCatalogProgress({ factory, timeoutMs: 20 });

		expect(result.records.map(({ showAlias }) => showAlias)).toEqual(
			[...values]
				.sort((left, right) => right.updatedAt - left.updatedAt)
				.map(({ showAlias }) => showAlias)
		);
		expect(result.skippedCount).toBe(0);
		expect(database.close).toHaveBeenCalledOnce();
	});

	it('waits for already queued writes before opening the listing transaction', async () => {
		let releaseWrite: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => (releaseWrite = resolve));
		const queued = coordinateCatalogProgressOperation('queued-before-list', () => gate);
		const { factory } = listFactory([]);
		const listing = listCatalogProgress({ factory, timeoutMs: 20 });

		await Promise.resolve();
		expect(factory.open).not.toHaveBeenCalled();
		releaseWrite?.();
		await queued;
		await listing;
		expect(factory.open).toHaveBeenCalledOnce();
	});

	it('waits until follow-up work queued by a settling writer is also complete', async () => {
		let releaseFirst: (() => void) | undefined;
		let releaseSecond: (() => void) | undefined;
		const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
		const secondGate = new Promise<void>((resolve) => (releaseSecond = resolve));
		const first = coordinateCatalogProgressOperation('coalesced-before-list', () => firstGate);
		let second: Promise<void> | undefined;
		void first.then(() => {
			second = coordinateCatalogProgressOperation('coalesced-before-list', () => secondGate);
		});
		const { factory } = listFactory([]);
		const listing = listCatalogProgress({ factory, timeoutMs: 50 });

		releaseFirst?.();
		await first;
		await vi.waitFor(() => expect(second).toBeDefined());
		expect(factory.open).not.toHaveBeenCalled();
		releaseSecond?.();
		await second;
		await listing;
		expect(factory.open).toHaveBeenCalledOnce();
	});

	it('bounds waiting for a queued operation that never settles', async () => {
		vi.useFakeTimers();
		try {
			let release: (() => void) | undefined;
			const gate = new Promise<void>((resolve) => (release = resolve));
			const stalled = coordinateCatalogProgressOperation('stalled-before-list', () => gate);
			const { factory } = listFactory([]);
			const listing = listCatalogProgress({ factory, timeoutMs: 20 });
			const expectation = expect(listing).rejects.toBeInstanceOf(CatalogPersistenceTimeoutError);

			await vi.advanceTimersByTimeAsync(20);
			await expectation;
			expect(factory.open).not.toHaveBeenCalled();
			release?.();
			await stalled;
		} finally {
			vi.useRealTimers();
		}
	});

	it('returns defensive validated copies and skips malformed or incompatible records', async () => {
		const original = listedProgress('valid', Date.UTC(2026, 0, 1));
		const incompatible = { ...listedProgress('old', Date.UTC(2026, 0, 2)), matcherVersion: 999 };
		const malformed = { showAlias: 'broken', updatedAt: Date.UTC(2026, 0, 3) };
		const { factory } = listFactory([original, incompatible, malformed]);

		const result = await listCatalogProgress({ factory, timeoutMs: 20 });
		expect(result.records).toHaveLength(1);
		expect(result.skippedCount).toBe(2);
		expect(result.records[0]).not.toBe(original);
		result.records[0].playlist.title = 'Changed copy';
		expect(original.playlist.title).toBe('Title');
	});

	it('preserves valid local scan timing while discarding malformed entries individually', async () => {
		const validSession = {
			id: 'valid-session',
			startedAt: Date.UTC(2026, 0, 1),
			endedAt: Date.UTC(2026, 0, 1, 0, 1),
			activeDurationMs: 60_000,
			outcome: 'completed',
			processedEpisodes: 2,
			successfulEpisodes: 2,
			failedEpisodes: 0,
			longestMatchingRequestMs: 30_000
		};
		const stored = {
			...listedProgress('timed', Date.UTC(2026, 0, 2)),
			scanTiming: {
				history: [validSession, { ...validSession, id: '../invalid' }],
				active: { id: 'malformed' }
			}
		};
		const { factory } = listFactory([stored]);

		const result = await listCatalogProgress({ factory, timeoutMs: 20 });
		expect(result.skippedCount).toBe(0);
		expect(result.records[0].scanTiming).toEqual({ history: [validSession] });
		result.records[0].scanTiming!.history[0].outcome = 'failed';
		expect(validSession.outcome).toBe('completed');
	});

	it('does not make Spotify or NTS fetches while listing', async () => {
		const fetchSpy = vi.spyOn(globalThis, 'fetch');
		const { factory } = listFactory([listedProgress('offline', Date.UTC(2026, 0, 1))]);

		await listCatalogProgress({ factory, timeoutMs: 20 });
		expect(fetchSpy).not.toHaveBeenCalled();
		fetchSpy.mockRestore();
	});

	it('rejects and closes the database when getAll fails', async () => {
		const { factory, database, request } = listFactory([]);
		Object.defineProperty(request, 'error', { value: new Error('getAll failed') });
		vi.mocked(factory.open).mockImplementation(() => {
			const openRequest = { result: database } as IDBOpenDBRequest;
			queueMicrotask(() => {
				openRequest.onsuccess?.(new Event('success'));
				queueMicrotask(() => request.onerror?.(new Event('error')));
			});
			return openRequest;
		});

		await expect(listCatalogProgress({ factory, timeoutMs: 20 })).rejects.toThrow('getAll failed');
		expect(database.close).toHaveBeenCalledOnce();
	});

	it('rejects and closes the database when the listing transaction fails', async () => {
		const { factory, database, transaction } = listFactory([]);
		Object.defineProperty(transaction, 'error', { value: new Error('transaction failed') });
		vi.mocked(factory.open).mockImplementation(() => {
			const openRequest = { result: database } as IDBOpenDBRequest;
			queueMicrotask(() => {
				openRequest.onsuccess?.(new Event('success'));
				queueMicrotask(() => transaction.onerror?.(new Event('error')));
			});
			return openRequest;
		});

		await expect(listCatalogProgress({ factory, timeoutMs: 20 })).rejects.toThrow(
			'transaction failed'
		);
		expect(database.close).toHaveBeenCalledOnce();
	});

	it('aborts, rejects, and closes a listing transaction that never settles', async () => {
		vi.useFakeTimers();
		try {
			const request = {} as IDBRequest<unknown[]>;
			const transaction = {
				error: null,
				abort: vi.fn(),
				objectStore: () => ({ getAll: () => request })
			} as unknown as IDBTransaction;
			const database = {
				transaction: () => transaction,
				close: vi.fn()
			} as unknown as IDBDatabase;
			const openRequest = { result: database } as IDBOpenDBRequest;
			const factory = {
				open: vi.fn(() => {
					queueMicrotask(() => openRequest.onsuccess?.(new Event('success')));
					return openRequest;
				})
			} as unknown as IDBFactory;
			const listing = listCatalogProgress({ factory, timeoutMs: 20 });
			const expectation = expect(listing).rejects.toBeInstanceOf(CatalogPersistenceTimeoutError);

			await vi.advanceTimersByTimeAsync(20);
			await expectation;
			expect(transaction.abort).toHaveBeenCalledOnce();
			expect(database.close).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});

	it('rejects an IndexedDB open failure without exposing it through a result', async () => {
		const openRequest = { error: new Error('private database detail') } as IDBOpenDBRequest;
		const factory = {
			open: vi.fn(() => {
				queueMicrotask(() => openRequest.onerror?.(new Event('error')));
				return openRequest;
			})
		} as unknown as IDBFactory;

		await expect(listCatalogProgress({ factory, timeoutMs: 20 })).rejects.toThrow(
			'private database detail'
		);
	});
});

describe('catalogue progress reset', () => {
	it('deletes only the current show record', async () => {
		const records = new Map([
			['show-a', { ...progress, showAlias: 'show-a' }],
			['show-b', { ...progress, showAlias: 'show-b' }]
		]);
		const transaction = {
			error: null,
			abort: vi.fn(),
			objectStore: () => objectStore
		} as unknown as IDBTransaction;
		const objectStore = {
			delete: vi.fn((showAlias: string) => {
				records.delete(showAlias);
				queueMicrotask(() => transaction.oncomplete?.(new Event('complete')));
			})
		};
		const database = {
			transaction: vi.fn(() => transaction),
			close: vi.fn()
		} as unknown as IDBDatabase;
		const openRequest = { result: database } as IDBOpenDBRequest;
		const factory = {
			open: vi.fn(() => {
				queueMicrotask(() => openRequest.onsuccess?.(new Event('success')));
				return openRequest;
			})
		} as unknown as IDBFactory;

		await deleteCatalogProgress('show-a', { factory, timeoutMs: 20 });

		expect(objectStore.delete).toHaveBeenCalledWith('show-a');
		expect(records.has('show-a')).toBe(false);
		expect(records.has('show-b')).toBe(true);
	});
});

describe('catalogue progress atomic updates', () => {
	const updateFactory = (initial: CatalogProgress) => {
		let stored = initial;
		let writeCompleted = false;
		let transaction: IDBTransaction;
		const put = vi.fn((next: CatalogProgress) => {
			stored = next;
			queueMicrotask(() => {
				writeCompleted = true;
				transaction.oncomplete?.(new Event('complete'));
			});
		});
		const database = {
			transaction: vi.fn(() => {
				transaction = {
					error: null,
					abort: vi.fn()
				} as unknown as IDBTransaction;
				const objectStore = {
					get: () => {
						const request = {} as IDBRequest<CatalogProgress>;
						queueMicrotask(() => {
							Object.defineProperty(request, 'result', { value: stored });
							request.onsuccess?.(new Event('success'));
							if (put.mock.calls.length === 0) {
								queueMicrotask(() => transaction.oncomplete?.(new Event('complete')));
							}
						});
						return request;
					},
					put
				};
				Object.assign(transaction, { objectStore: () => objectStore });
				return transaction;
			}),
			close: vi.fn()
		} as unknown as IDBDatabase;
		const factory = {
			open: vi.fn(() => {
				const request = { result: database } as IDBOpenDBRequest;
				queueMicrotask(() => request.onsuccess?.(new Event('success')));
				return request;
			})
		} as unknown as IDBFactory;
		return {
			factory,
			database,
			put,
			getStored: () => stored,
			writeCompleted: () => writeCompleted
		};
	};

	it('performs no record write and preserves updatedAt for a semantic no-op', async () => {
		const { factory, database, put, getStored } = updateFactory(progress);
		const result = await updateCatalogProgress('show', (current) => current, {
			factory,
			timeoutMs: 50
		});

		expect(put).not.toHaveBeenCalled();
		expect(result.updatedAt).toBe(1);
		expect(getStored().updatedAt).toBe(1);
		expect(database.close).toHaveBeenCalledOnce();
	});

	it('reads the latest queued record and resolves only after its replacement is committed', async () => {
		const { factory, database, put, getStored, writeCompleted } = updateFactory(progress);

		const result = await updateCatalogProgress(
			'show',
			(current) => ({ ...current, updatedAt: 2 }),
			{ factory, timeoutMs: 50 }
		);

		expect(result.updatedAt).toBe(2);
		expect(getStored().updatedAt).toBe(2);
		expect(put).toHaveBeenCalledOnce();
		expect(writeCompleted()).toBe(true);
		expect(database.close).toHaveBeenCalledOnce();
	});
});

describe('catalogue progress operation coordination', () => {
	it('serializes save, restore, and delete operations for the same show', async () => {
		let releaseSave: (() => void) | undefined;
		const saveGate = new Promise<void>((resolve) => {
			releaseSave = resolve;
		});
		const order: string[] = [];
		const save = coordinateCatalogProgressOperation('serialized-show', async () => {
			order.push('save:start');
			await saveGate;
			order.push('save:end');
		});
		const restore = coordinateCatalogProgressOperation('serialized-show', async () => {
			order.push('restore');
		});
		const remove = coordinateCatalogProgressOperation('serialized-show', async () => {
			order.push('delete');
		});

		await vi.waitFor(() => expect(order).toEqual(['save:start']));
		releaseSave?.();
		await Promise.all([save, restore, remove]);
		expect(order).toEqual(['save:start', 'save:end', 'restore', 'delete']);
	});

	it('allows different shows to make progress independently', async () => {
		let releaseFirstShow: (() => void) | undefined;
		const firstShowGate = new Promise<void>((resolve) => {
			releaseFirstShow = resolve;
		});
		const started: string[] = [];
		const first = coordinateCatalogProgressOperation('independent-a', async () => {
			started.push('a');
			await firstShowGate;
		});
		const second = coordinateCatalogProgressOperation('independent-b', async () => {
			started.push('b');
		});

		await second;
		expect(started).toEqual(['a', 'b']);
		releaseFirstShow?.();
		await first;
	});

	it('makes a same-show read observe the latest settled write', async () => {
		let releaseWrite: (() => void) | undefined;
		const writeGate = new Promise<void>((resolve) => {
			releaseWrite = resolve;
		});
		let stored = 'before';
		const write = coordinateCatalogProgressOperation('read-after-write', async () => {
			await writeGate;
			stored = 'after';
		});
		const read = coordinateCatalogProgressOperation('read-after-write', async () => stored);

		releaseWrite?.();
		await write;
		await expect(read).resolves.toBe('after');
	});

	it('recovers the per-show queue after an operation fails', async () => {
		const recovered = vi.fn(async () => 'recovered');
		await expect(
			coordinateCatalogProgressOperation('failure-show', async () => {
				throw new Error('IndexedDB failed');
			})
		).rejects.toThrow('IndexedDB failed');
		await expect(coordinateCatalogProgressOperation('failure-show', recovered)).resolves.toBe(
			'recovered'
		);
		expect(recovered).toHaveBeenCalledOnce();
	});

	it('prevents an old pending writer from recreating a record after a queued reset', async () => {
		const records = new Map<string, string>();
		let releaseOldWriter: (() => void) | undefined;
		const oldWriterGate = new Promise<void>((resolve) => {
			releaseOldWriter = resolve;
		});
		const writer = createLatestSnapshotWriter(
			(snapshot: string) =>
				coordinateCatalogProgressOperation('replacement-show', async () => {
					if (snapshot === 'running') await oldWriterGate;
					records.set('replacement-show', snapshot);
				}),
			() => undefined
		);
		writer.enqueue('running');
		writer.enqueue('coalesced pending snapshot');
		writer.discardPending();
		const reset = coordinateCatalogProgressOperation('replacement-show', async () => {
			records.delete('replacement-show');
		});

		releaseOldWriter?.();
		await Promise.all([writer.flush(), reset]);
		expect(records.has('replacement-show')).toBe(false);
	});

	it('orders old and replacement component writers around a restore', async () => {
		let releaseOldWriter: (() => void) | undefined;
		const oldWriterGate = new Promise<void>((resolve) => {
			releaseOldWriter = resolve;
		});
		let stored = 'initial';
		let replacementObserved = '';
		const oldWriter = coordinateCatalogProgressOperation('hmr-show', async () => {
			await oldWriterGate;
			stored = 'old';
		});
		const restore = coordinateCatalogProgressOperation('hmr-show', async () => {
			stored = 'restored';
		});
		const replacementWriter = coordinateCatalogProgressOperation('hmr-show', async () => {
			replacementObserved = stored;
			stored = `${stored} + replacement edit`;
		});

		releaseOldWriter?.();
		await Promise.all([oldWriter, restore, replacementWriter]);
		expect(replacementObserved).toBe('restored');
		expect(stored).toBe('restored + replacement edit');
	});
});

describe('latest review snapshot writer', () => {
	it('starts persistence immediately, coalesces redundant writes, and does not block cancellation', async () => {
		let releaseFirst: (() => void) | undefined;
		const firstWrite = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const written: number[] = [];
		const writer = createLatestSnapshotWriter(
			async (snapshot: number) => {
				written.push(snapshot);
				if (snapshot === 1) await firstWrite;
			},
			() => undefined
		);
		const controller = new AbortController();

		writer.enqueue(1);
		writer.enqueue(2);
		writer.enqueue(3);
		controller.abort();

		expect(written).toEqual([1]);
		expect(controller.signal.aborted).toBe(true);
		releaseFirst?.();
		await writer.flush();
		expect(written).toEqual([1, 3]);
	});
});
