<script lang="ts">
	import Button from './button.svelte';
	import type { CopyComparison, CopyComparisonResult } from '$lib/utils/catalog-copy-comparison';

	export let result: CopyComparisonResult | undefined = undefined;
	export let stale = false;
	export let busy = false;
	export let refreshDisabled = false;
	export let onRefresh: () => void;

	const pageSize = 30;
	let episodeLimit = pageSize;
	let trackLimit = pageSize;
	$: comparison = result?.status === 'ready' ? result.comparison : undefined;
	$: if (!comparison) {
		episodeLimit = pageSize;
		trackLimit = pageSize;
	}
</script>

{#snippet values(changes: CopyComparison['settings'])}
	<dl>
		{#each changes as change}
			<dt>{change.label}</dt>
			{#if change.browser === undefined}
				<dd>Differs between copies</dd>
			{:else}
				<dd><strong>Browser:</strong> {change.browser || '(empty)'}</dd>
				<dd><strong>Cloud:</strong> {change.cloud || '(empty)'}</dd>
			{/if}
		{/each}
	</dl>
{/snippet}

<section aria-label="Compare browser and cloud copies" class="copy-comparison">
	<p>Browser is the progress shown in this tab. Cloud is the saved server copy.</p>
	{#if stale}
		<p role="alert">
			This comparison is stale. A copy changed or could no longer be checked. Refresh before
			choosing.
		</p>
	{:else if result?.status === 'error'}
		<p role="alert">{result.message}</p>
	{:else if !comparison}
		<p role="status">Reading both copies…</p>
	{:else}
		{#if comparison.incomplete}
			<p role="alert">
				Some saved differences could not be explained. Review the differences below and keep a
				backup before choosing.
			</p>
		{/if}
		{#if comparison.episodes.length || comparison.tracks.length || comparison.settings.length}
			<p role="status">
				<strong>{comparison.episodes.length}</strong> episode changes ·
				<strong>{comparison.tracks.length}</strong> track occurrences with changes ·
				<strong>{comparison.settings.length}</strong> settings or catalogue details changed
			</p>
			{#if comparison.episodes.length}
				<details>
					<summary>Episode details</summary>
					{#each comparison.episodes.slice(0, episodeLimit) as episode}
						<p><strong>{episode.label}</strong></p>
						{@render values(episode.changes)}
					{/each}
					{#if episodeLimit < comparison.episodes.length}
						<Button
							type="button"
							size="sm"
							variant="outline"
							on:click={() => (episodeLimit += pageSize)}>Show more episodes</Button
						>
					{/if}
				</details>
			{/if}
			{#if comparison.tracks.length}
				<details>
					<summary>Track and review details</summary>
					{#each comparison.tracks.slice(0, trackLimit) as track}
						<p><strong>{track.label}</strong><br />{track.episode}</p>
						{@render values(track.changes)}
					{/each}
					{#if trackLimit < comparison.tracks.length}
						<Button
							type="button"
							size="sm"
							variant="outline"
							on:click={() => (trackLimit += pageSize)}>Show more tracks</Button
						>
					{/if}
				</details>
			{/if}
			{#if comparison.settings.length}
				<details>
					<summary>Playlist and catalogue details</summary>
					{@render values(comparison.settings)}
				</details>
			{/if}
		{:else if !comparison.incomplete}
			<p role="status">No differences in episodes, track selections, or settings.</p>
			<p>The conflict check can also detect differences in saved bookkeeping.</p>
		{/if}
		{#if busy}<p role="status">Checking whether the comparison is still current…</p>{/if}
	{/if}
	<p>
		<strong>Use cloud copy here:</strong> replaces this browser’s progress. Browser-only scans, reviews
		and playlist settings would be lost from this browser.
	</p>
	<p>
		<strong>Replace cloud with this browser:</strong> replaces the saved cloud progress. Cloud-only scans,
		reviews and playlist settings would be lost from the cloud copy.
	</p>
	<Button
		type="button"
		size="sm"
		variant="outline"
		disabled={busy || refreshDisabled}
		on:click={onRefresh}>Refresh comparison</Button
	>
</section>

<style lang="postcss">
	.copy-comparison {
		margin-top: 12px;
		padding: 12px;
		border: 1px solid currentColor;
		overflow-wrap: anywhere;
	}

	.copy-comparison > * + * {
		margin-top: 8px;
	}

	summary {
		cursor: pointer;
		font-weight: 600;
	}

	dl {
		margin: 4px 0 12px;
		padding-left: 12px;
	}

	dt {
		font-weight: 600;
	}

	dd {
		margin: 0;
	}
</style>
