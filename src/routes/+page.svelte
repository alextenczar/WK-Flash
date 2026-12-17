<script lang="ts">
	import { goto } from '$app/navigation';
	import { onMount } from 'svelte';
	import { apiKey } from '$lib/storage';
	import { readPersistent, writePersistent, whenPersistentStorageReady } from '$lib/persistent-storage';
	import { hasResumableReviewSession } from '$lib/review-session';
	import LandingPage from '$lib/components/LandingPage.svelte';
	import Seo from '$lib/components/Seo.svelte';
	import { defaultDescription, defaultTitle } from '$lib/seo';
	import { pendingReviews } from '$lib/review-outbox';
	import {
		getCachedReviewQueue,
		getSubjectsByIds,
		getReviewOverview,
		getJLPTProgressData,
		REVIEW_QUEUE_FRESH_MS,
		WaniKaniError
	} from '$lib/wanikani/api';
	import type { LevelRadical, NextReviewBatch } from '$lib/wanikani/api';
	import type {
		ReviewCard,
		WKAssignment,
		WKReviewStatistic,
		WKSubject,
		WKUser
	} from '$lib/wanikani/types';
	import { primaryMeaning, subjectImageUrl, subjectRouteId } from '$lib/wanikani/matching';
	import type { WeakestItem } from '$lib/wanikani/weakest-items';
	import type { DailyReviewActivity } from '$lib/wanikani/daily-review-activity';
	import { calculateDailyReviewForecast } from '$lib/wanikani/daily-review-forecast';

	const REVIEW_COUNT_KEY = 'wk-flash:last-due-count';
	const NEW_LESSONS_PER_DAY_KEY = 'wk-flash:new-lessons-per-day';
	const FORECAST_WINDOW_DAYS = [30, 60, 90, 180, 365] as const;
	const hour = new Date().getHours();
	const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';

	let user = $state<WKUser | null>(null);
	let reviewCount = $state<number | null>(null);
	let weakestItems = $state<WeakestItem[] | null>(null);
	let dailyReviewActivity = $state<DailyReviewActivity | null>(null);
	let weakestExpanded = $state(false);
	let nextReviewBatch = $state<NextReviewBatch | null | undefined>(undefined);
	let upcomingReviewBatches = $state<NextReviewBatch[] | undefined>(undefined);
	let selectedUpcomingHour = $state<number | null>(null);
	let upcomingSubjects = $state<WKSubject[]>([]);
	let upcomingSubjectsLoading = $state(false);
	let upcomingSubjectsError = $state('');
	let currentLevelKanji = $state<{
		id: number;
		character: string;
		srsStage: number | null;
		availableAt: string | null;
		passedAt: string | null;
		unlocked: boolean;
	}[] | null>(null);
	let currentLevelRadicals = $state<LevelRadical[] | null>(null);
	let guruRadicalCount = $derived(currentLevelRadicals?.filter((item) => item.passedAt !== null).length ?? 0);
	let guruKanjiCount = $derived(currentLevelKanji?.filter((item) => item.passedAt !== null).length ?? 0);
	// Locked kanji go last, dimmed, so the unlocked ones read first.
	let orderedLevelKanji = $derived(
		currentLevelKanji
			? [...currentLevelKanji.filter((item) => item.unlocked), ...currentLevelKanji.filter((item) => !item.unlocked)]
			: []
	);
	let requiredGuruKanji = $derived(currentLevelKanji?.length ? Math.ceil(currentLevelKanji.length * 0.9) : 0);
	type DashboardItemKey = `kanji:${string}` | `radical:${string}`;
	let selectedItemKey = $state<DashboardItemKey | null>(null);
	let selectedItemPopupPosition = $state<{ left: number; top: number } | null>(null);
	/** Last pointer type seen, because click events do not include pointerType. */
	let lastPointerType = $state<string>('mouse');
	let now = $state(Date.now());
	let hasSavedReview = $state(false);
	let hasCachedReviewQueue = $state(false);
	let loading = $state(true);
	let error = $state('');
	// False on the server and during hydrate so crawlers get the landing page HTML.
	let clientReady = $state(false);
	let loadingRequest = false;
	let refreshedForBatch: string | null = null;
	let newLessonsPerDay = $state(5);
	let forecastAssignments = $state<WKAssignment[] | null>(null);
	let forecastSubjects = $state<WKSubject[] | null>(null);
	let forecastCurrentLevel = $state<number | null>(null);
	let forecastReviewStatistics = $state<WKReviewStatistic[] | null>(null);
	let forecastLoading = $state(false);
	let forecastError = $state('');
	let forecastRequest = false;
	let forecastHorizonDays = $state(30);

	const dailyReviewForecast = $derived.by(() => {
		if (!forecastAssignments || !forecastSubjects || forecastCurrentLevel === null) return null;
		return calculateDailyReviewForecast({
			assignments: forecastAssignments,
			subjects: forecastSubjects,
			currentLevel: forecastCurrentLevel,
			newLessonsPerDay,
			reviewStatistics: forecastReviewStatistics,
			currentReviewCount: reviewCount ?? undefined,
			todayUpcomingReviewCount: todayUpcomingReviewCount ?? undefined,
			horizonDays: forecastHorizonDays,
			now: new Date(now)
		});
	});
	const forecastPeak = $derived(dailyReviewForecast?.peakDailyReviews ?? 0);

	function clampNewLessonsPerDay(value: number): number {
		if (!Number.isFinite(value)) return 0;
		return Math.max(0, Math.min(100, Math.round(value)));
	}

	function persistNewLessonsPerDay(value: number) {
		newLessonsPerDay = clampNewLessonsPerDay(value);
		writePersistent(NEW_LESSONS_PER_DAY_KEY, String(newLessonsPerDay));
	}

	async function loadDailyReviewForecast(forceRefresh = false) {
		if (!$apiKey || !navigator.onLine || forecastRequest) return;
		if (!forceRefresh && forecastAssignments && forecastSubjects && forecastCurrentLevel !== null) return;
		forecastRequest = true;
		forecastLoading = true;
		forecastError = '';
		try {
			const data = await getJLPTProgressData($apiKey, {
				includeForecastData: false,
				includeReviewStatistics: true
			});
			forecastAssignments = data.activityAssignments;
			forecastSubjects = data.activitySubjects;
			forecastCurrentLevel = data.currentLevel;
			forecastReviewStatistics = data.reviewStatistics;
		} catch (cause) {
			forecastError = cause instanceof WaniKaniError
				? cause.message
				: 'Unable to estimate upcoming review load.';
		} finally {
			forecastLoading = false;
			forecastRequest = false;
		}
	}

	function formatForecastDayLabel(date: Date, index: number): string {
		if (index === 0) return 'Today';
		if (index === 1) return 'Tomorrow';
		return new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(date);
	}

	function showCachedQueue(
		cards: ReviewCard[],
		cachedUser?: WKUser,
		serverReviewCount?: number,
		upcomingBatch?: NextReviewBatch | null,
		nextDayBatches?: NextReviewBatch[],
		cachedWeakestItems?: WeakestItem[] | null,
		cachedDailyReviewActivity?: DailyReviewActivity | null
	) {
		const pendingAssignmentIds = new Set($pendingReviews.map((review) => review.assignmentId));
		const availableCards = cards.filter((card) => !pendingAssignmentIds.has(card.assignmentId));
		if (cachedUser) user = cachedUser;
		nextReviewBatch = upcomingBatch;
		upcomingReviewBatches = nextDayBatches;
		if (cachedWeakestItems !== undefined) weakestItems = cachedWeakestItems;
		dailyReviewActivity = cachedDailyReviewActivity ?? null;
		reviewCount = navigator.onLine && serverReviewCount !== undefined
			? Math.max(0, serverReviewCount - pendingAssignmentIds.size)
			: availableCards.length;
		hasCachedReviewQueue = availableCards.length > 0;
		writePersistent(REVIEW_COUNT_KEY, String(reviewCount));
	}

	async function load(forceRefresh = false) {
		if (loadingRequest) return;
		loadingRequest = true;
		loading = true;
		error = '';
		const cachedQueue = await getCachedReviewQueue();
		try {
			if (
				!forceRefresh &&
				cachedQueue &&
				currentLevelKanji !== null &&
				currentLevelRadicals !== null &&
				typeof cachedQueue.reviewCount === 'number' &&
				cachedQueue.reviewCount > 0 &&
				cachedQueue.nextReviewBatch !== undefined &&
				(!cachedQueue.nextReviewBatch || Date.parse(cachedQueue.nextReviewBatch.availableAt) > Date.now()) &&
				Date.now() - cachedQueue.fetchedAt < REVIEW_QUEUE_FRESH_MS
			) {
				showCachedQueue(
					cachedQueue.cards,
					cachedQueue.user,
					cachedQueue.reviewCount,
					cachedQueue.nextReviewBatch,
					cachedQueue.upcomingReviewBatches,
					cachedQueue.weakestItems,
					cachedQueue.dailyReviewActivity
				);
				void loadDailyReviewForecast();
				return;
			}
			const overview = await getReviewOverview($apiKey, { forceRefresh });
			user = overview.user;
			currentLevelKanji = overview.currentLevelKanji;
			currentLevelRadicals = overview.currentLevelRadicals;
			showCachedQueue(
				overview.cards,
				overview.user,
				overview.reviewCount,
				overview.nextReviewBatch,
				overview.upcomingReviewBatches,
				overview.weakestItems,
				overview.dailyReviewActivity
			);
			void loadDailyReviewForecast(forceRefresh);
		} catch (e) {
			if (cachedQueue) {
				showCachedQueue(
					cachedQueue.cards,
					cachedQueue.user,
					cachedQueue.reviewCount,
					cachedQueue.nextReviewBatch,
					cachedQueue.upcomingReviewBatches,
					cachedQueue.weakestItems,
					cachedQueue.dailyReviewActivity
				);
				error = !navigator.onLine
					? hasSavedReview
						? 'You are offline. Your saved review is ready to continue.'
						: 'You are offline. You can start from your saved review queue.'
					: 'Unable to refresh. Showing your saved review queue.';
			} else {
				error = !navigator.onLine
					? 'You are offline. Connect to load and save your review queue.'
					: e instanceof WaniKaniError
						? e.message
						: 'Something went wrong.';
			}
		} finally {
			loading = false;
			loadingRequest = false;
		}
	}

	onMount(() => {
		clientReady = true;
		const handleOnline = () => void load(true);
		const countdownTimer = window.setInterval(() => {
			now = Date.now();
			if (
				nextReviewBatch &&
				Date.parse(nextReviewBatch.availableAt) <= now &&
				refreshedForBatch !== nextReviewBatch.availableAt &&
				!loadingRequest
			) {
				refreshedForBatch = nextReviewBatch.availableAt;
				void load(true);
			}
		}, 1000);
		window.addEventListener('online', handleOnline);
		void (async () => {
			await whenPersistentStorageReady();
			// Runs on every visit, so a review older than the limit is cleared before the resume option is shown.
			hasSavedReview = hasResumableReviewSession($apiKey);
			const storedCount = readPersistent(REVIEW_COUNT_KEY);
			if (storedCount !== null) {
				const cachedCount = Number(storedCount);
				if (Number.isInteger(cachedCount) && cachedCount >= 0) reviewCount = cachedCount;
			}
			const storedNewLessons = Number(readPersistent(NEW_LESSONS_PER_DAY_KEY));
			if (Number.isInteger(storedNewLessons) && storedNewLessons >= 0) {
				newLessonsPerDay = clampNewLessonsPerDay(storedNewLessons);
			}
			const cachedQueue = await getCachedReviewQueue();
			nextReviewBatch = cachedQueue?.nextReviewBatch;
			upcomingReviewBatches = cachedQueue?.upcomingReviewBatches;
			weakestItems = cachedQueue?.weakestItems ?? null;
			dailyReviewActivity = cachedQueue?.dailyReviewActivity ?? null;
			const pendingAssignmentIds = new Set($pendingReviews.map((review) => review.assignmentId));
			const availableCards = cachedQueue?.cards.filter(
				(card) => !pendingAssignmentIds.has(card.assignmentId)
			);
			hasCachedReviewQueue = Boolean(availableCards?.length);
			if (availableCards && (reviewCount === null || !navigator.onLine)) {
				reviewCount = availableCards.length;
			}
			if (!$apiKey) return;
			if (!navigator.onLine) {
				error = hasSavedReview
					? 'You are offline. Your saved review is ready to continue.'
					: hasCachedReviewQueue
						? 'You are offline. You can start from your saved review queue.'
						: 'You are offline. Connect once to load and save your review queue.';
				loading = false;
				return;
			}
			await load();
			void loadDailyReviewForecast();
		})();
		return () => {
			window.clearInterval(countdownTimer);
			window.removeEventListener('online', handleOnline);
		};
	});

	function formatCountdown(availableAt: string): string {
		const seconds = Math.max(0, Math.ceil((Date.parse(availableAt) - now) / 1000));
		const hours = Math.floor(seconds / 3600);
		const minutes = Math.floor((seconds % 3600) / 60);
		const remainingSeconds = seconds % 60;
		return [hours, minutes, remainingSeconds].map((value) => String(value).padStart(2, '0')).join(':');
	}

	const totalUpcomingReviews = $derived(
		upcomingReviewBatches?.reduce((total, batch) => total + batch.count, 0) ?? null
	);
	const todayUpcomingReviewCount = $derived.by(() => {
		if (!upcomingReviewBatches) return null;
		const endOfToday = new Date(now);
		endOfToday.setHours(24, 0, 0, 0);
		return upcomingReviewBatches.reduce((total, batch) => {
			const availableAt = Date.parse(batch.availableAt);
			return availableAt >= now && availableAt < endOfToday.getTime()
				? total + batch.count
				: total;
		}, 0);
	});
	const hourlyUpcomingReviews = $derived.by(() => {
		const start = new Date(now);
		start.setMinutes(0, 0, 0);
		return Array.from({ length: 24 }, (_, index) => {
			const hourStart = new Date(start);
			hourStart.setHours(start.getHours() + index);
			const hourEnd = new Date(hourStart);
			hourEnd.setHours(hourStart.getHours() + 1);
			const count = upcomingReviewBatches?.reduce((total, batch) => {
				const availableAt = Date.parse(batch.availableAt);
				return availableAt >= hourStart.getTime() && availableAt < hourEnd.getTime()
					? total + batch.count
					: total;
			}, 0) ?? 0;
			const subjectIds = upcomingReviewBatches?.flatMap((batch) => {
				const availableAt = Date.parse(batch.availableAt);
				return availableAt >= hourStart.getTime() && availableAt < hourEnd.getTime()
					? batch.subjectIds
					: [];
			}) ?? [];
			return { start: hourStart, count, subjectIds };
		});
	});

	function formatHour(value: Date): string {
		return new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).format(value);
	}

	function subjectPath(subject: WKSubject): string {
		const type = subject.object === 'vocabulary' || subject.object === 'kana_vocabulary'
			? 'vocab'
			: subject.object;
		return `/${type}/${encodeURIComponent(subjectRouteId(subject))}?from=home`;
	}

	function subjectTypeLabel(subject: WKSubject): string {
		if (subject.object === 'kana_vocabulary') return 'Vocabulary';
		return subject.object.charAt(0).toUpperCase() + subject.object.slice(1);
	}

	async function toggleUpcomingReviewItems(hour: { start: Date; subjectIds: number[] }) {
		const hourKey = hour.start.getTime();
		if (selectedUpcomingHour === hourKey) {
			selectedUpcomingHour = null;
			upcomingSubjects = [];
			upcomingSubjectsError = '';
			return;
		}
		selectedUpcomingHour = hourKey;
		upcomingSubjects = [];
		upcomingSubjectsError = '';
		upcomingSubjectsLoading = true;
		try {
			const subjects = await getSubjectsByIds($apiKey, hour.subjectIds);
			if (selectedUpcomingHour === hourKey) upcomingSubjects = subjects;
		} catch {
			if (selectedUpcomingHour === hourKey) {
				upcomingSubjectsError = 'Unable to load the items in this review batch.';
			}
		} finally {
			if (selectedUpcomingHour === hourKey) upcomingSubjectsLoading = false;
		}
	}

	/** Hours and minutes until a future review, e.g. "in 2 hours" or "in 15 minutes". */
	function formatUntilDue(dueAt: number): string {
		const totalMinutes = Math.max(1, Math.ceil((dueAt - now) / 60_000));
		if (totalMinutes < 60) {
			return `in ${totalMinutes} minute${totalMinutes === 1 ? '' : 's'}`;
		}
		const hours = Math.floor(totalMinutes / 60);
		const minutes = totalMinutes % 60;
		const hourPart = `${hours} hour${hours === 1 ? '' : 's'}`;
		if (minutes === 0) return `in ${hourPart}`;
		return `in ${hourPart} ${minutes} minute${minutes === 1 ? '' : 's'}`;
	}

	function kanjiDueLabel(item: { srsStage: number | null; availableAt: string | null }): string {
		if (item.srsStage === null) return 'Not started';
		if (item.srsStage >= 9) return 'Burned; no further reviews';
		if (!item.availableAt) return 'No review scheduled';
		const dueAt = Date.parse(item.availableAt);
		if (!Number.isFinite(dueAt)) return 'Due date unavailable';
		if (dueAt <= now) return 'Due now';
		return `Due ${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(dueAt)}`;
	}

	function kanjiUntilLabel(item: { unlocked?: boolean; srsStage: number | null; availableAt: string | null }): string | null {
		if (item.unlocked === false) return null;
		if (item.srsStage === null || item.srsStage >= 9 || !item.availableAt) return null;
		const dueAt = Date.parse(item.availableAt);
		if (!Number.isFinite(dueAt) || dueAt <= now) return null;
		return `(${formatUntilDue(dueAt)})`;
	}

	function kanjiStatusLabel(item: { unlocked: boolean; srsStage: number | null; availableAt: string | null }): string {
		return item.unlocked ? kanjiDueLabel(item) : 'Locked: not unlocked yet';
	}

	function rememberPointerType(event: PointerEvent) {
		lastPointerType = event.pointerType || 'mouse';
	}

	function usesHoverNavigation(): boolean {
		if (lastPointerType === 'mouse') return true;
		if (lastPointerType === 'touch' || lastPointerType === 'pen') return false;
		return window.matchMedia('(hover: hover) and (pointer: fine)').matches;
	}

	function dismissItemPopup(event: MouseEvent) {
		if (!(event.target instanceof Element) || !event.target.closest('.kanji-item, .radical-item')) {
			selectedItemKey = null;
			selectedItemPopupPosition = null;
		}
	}

	function showItemPopup(event: MouseEvent, key: DashboardItemKey) {
		const target = event.currentTarget as HTMLElement;
		const bounds = target.getBoundingClientRect();
		const popupWidth = Math.min(192, window.innerWidth * 0.75);
		const left = Math.max(
			12,
			Math.min(bounds.left + bounds.width / 2 - popupWidth / 2, window.innerWidth - popupWidth - 12)
		);
		const popupHeight = 64;
		const below = bounds.bottom + 8;
		const top = below + popupHeight <= window.innerHeight - 8
			? below
			: Math.max(8, bounds.top - popupHeight - 8);
		selectedItemKey = key;
		selectedItemPopupPosition = { left, top };
	}

	function handleDashboardItemActivate(event: MouseEvent, key: DashboardItemKey, href: string) {
		if (!usesHoverNavigation() && selectedItemKey !== key) {
			event.preventDefault();
			showItemPopup(event, key);
			return;
		}
		selectedItemKey = null;
		selectedItemPopupPosition = null;
		event.preventDefault();
		void goto(href);
	}
</script>

<svelte:window onclick={dismissItemPopup} onpointerdown={rememberPointerType} />

<Seo
	title={$apiKey && clientReady ? 'Home · WK Flash' : defaultTitle}
	description={defaultDescription}
	includeWebSite
/>

{#if !clientReady || !$apiKey}
	<div class="guest-only">
		<LandingPage />
	</div>
{:else}
<div class="container">
	{#if loading}
		<p>
			{reviewCount === null
				? 'Loading your review count...'
				: `Last known count: ${reviewCount} review${reviewCount === 1 ? '' : 's'} due.`}
		</p>
		{#if hasSavedReview}
			<a href="/review"><button class="primary">Continue Review</button></a>
		{/if}
		<div class="dashboard-skeleton" aria-hidden="true">
			<div class="skeleton skeleton-title"></div>
			<div class="skeleton skeleton-line"></div>
			<section class="level-kanji">
				<div class="level-kanji-heading">
					<div class="skeleton skeleton-heading"></div>
					<div class="skeleton skeleton-small"></div>
				</div>
				<div class="radical-grid">
					{#each Array(12) as _}
						<span class="skeleton skeleton-tile"></span>
					{/each}
				</div>
			</section>
			<section class="level-kanji">
				<div class="level-kanji-heading">
					<div class="skeleton skeleton-heading"></div>
					<div class="skeleton skeleton-small"></div>
				</div>
				<div class="kanji-grid">
					{#each Array(16) as _}
						<span class="skeleton skeleton-tile"></span>
					{/each}
				</div>
			</section>
		</div>
	{:else if error}
		<p class="error">{error}</p>
		<p>
			{reviewCount === null
				? 'Unable to load your review count.'
				: `Last known count: ${reviewCount} review${reviewCount === 1 ? '' : 's'} due.`}
		</p>
		{#if hasSavedReview}
			<p class="muted">Your in-progress review is saved on this device.</p>
			<a href="/review"><button class="primary">Continue Review</button></a>
		{:else if hasCachedReviewQueue}
			<a href="/review"><button class="primary">Start Saved Reviews</button></a>
		{:else}
			<a href="/settings">Check your API key in Settings</a>
		{/if}
		<button type="button" onclick={() => void load(true)}>Refresh</button>
	{:else}
		<h1>{greeting}, {user?.username}!</h1>
		<p>
			You have <strong>{reviewCount}</strong> review{reviewCount === 1 ? '' : 's'} due.
			{#if dailyReviewActivity}
				<span class="daily-review-activity">
					<strong>{dailyReviewActivity.count}</strong> completed today.
				</span>
			{/if}
			{#if nextReviewBatch !== undefined}
				<span class="next-review-batch">
					{#if nextReviewBatch}
						{#if Date.parse(nextReviewBatch.availableAt) > now}
							<strong>{nextReviewBatch.count}</strong> review{nextReviewBatch.count === 1 ? '' : 's'} coming in
							<time datetime={nextReviewBatch.availableAt}>{formatCountdown(nextReviewBatch.availableAt)}</time>.
						{:else}
							<strong>{nextReviewBatch.count}</strong> upcoming review{nextReviewBatch.count === 1 ? '' : 's'} available now.
						{/if}
					{:else}
						No more reviews are queued in the next 24 hours.
					{/if}
				</span>
			{/if}
		</p>

		{#if reviewCount === 0}
			<p>No reviews are available right now. Check back later.</p>
		{/if}
		{#if hasSavedReview}
			<p>You have a review in progress. Pick up where you left off.</p>
			<a href="/review"><button class="primary">Continue Review</button></a>
		{:else if reviewCount !== null && reviewCount > 0}
			<p class="muted">
				Each card asks for the meaning and reading together, then submits one combined result back
				to WaniKani.
			</p>
			<a href="/review"><button class="primary">Start Review</button></a>
		{/if}

		{#if currentLevelRadicals?.length}
			<section class="level-kanji" aria-labelledby="level-radicals-heading">
				<div class="level-kanji-heading">
					<h2 id="level-radicals-heading">Level {user?.level} radicals</h2>
					<p><strong>{guruRadicalCount}</strong> / {currentLevelRadicals.length} Guru'd</p>
				</div>
				<div class="radical-grid">
					{#each currentLevelRadicals as item (item.id)}
						<a
							href="/radical/{encodeURIComponent(item.slug)}?from=home"
							class="radical-item"
							data-tooltip="{item.meaning}: {kanjiDueLabel(item)}"
							data-until={kanjiUntilLabel(item)}
							aria-label="{item.meaning}: {kanjiDueLabel(item)}{kanjiUntilLabel(item) ? `, ${kanjiUntilLabel(item)}` : ''}"
							aria-expanded={selectedItemKey === `radical:${item.slug}`}
							onclick={(event) => handleDashboardItemActivate(event, `radical:${item.slug}`, `/radical/${encodeURIComponent(item.slug)}?from=home`)}
						>
							<span class="radical-glyph" lang="ja">
								{#if item.character}
									{item.character}
								{:else if item.imageUrl}
									<img class="radical-image" src={item.imageUrl} alt="" />
								{:else}
									{item.slug}
								{/if}
							</span>
							<span class="stage-track" aria-hidden="true">
								{#each Array(5) as _, index}
									<span class:filled={index < (item.passedAt !== null ? 5 : Math.min(item.srsStage ?? 0, 4))}></span>
								{/each}
							</span>
							{#if selectedItemKey === `radical:${item.slug}`}
								<span
									class="item-tooltip"
									role="status"
									style="left: {selectedItemPopupPosition?.left ?? 8}px; top: {selectedItemPopupPosition?.top ?? 8}px;"
								>{item.meaning}: {kanjiDueLabel(item)}{#if kanjiUntilLabel(item)}<br />{kanjiUntilLabel(item)}{/if}</span>
							{/if}
						</a>
					{/each}
				</div>
			</section>
		{/if}
		{#if currentLevelKanji?.length}
			<section class="level-kanji" aria-labelledby="level-kanji-heading">
				<div class="level-kanji-heading">
					<h2 id="level-kanji-heading">Level {user?.level} kanji</h2>
					<p><strong>{guruKanjiCount}</strong> / {currentLevelKanji.length} Guru'd</p>
				</div>
				<div class="kanji-grid">
					{#each orderedLevelKanji as item (item.character)}
						<button
							type="button"
							class="kanji-item"
							class:kanji-locked={!item.unlocked}
							data-tooltip={kanjiStatusLabel(item)}
							data-until={kanjiUntilLabel(item)}
							aria-label="{item.character}: {kanjiStatusLabel(item)}{kanjiUntilLabel(item) ? `, ${kanjiUntilLabel(item)}` : ''}"
							aria-expanded={selectedItemKey === `kanji:${item.character}`}
							onclick={(event) => handleDashboardItemActivate(event, `kanji:${item.character}`, `/kanji/${encodeURIComponent(item.character)}?from=home`)}
						>
							<span class="kanji-character">{item.character}</span>
							<span class="stage-track" aria-hidden="true">
								{#each Array(5) as _, index}
									<span class:filled={index < (item.passedAt !== null ? 5 : Math.min(item.srsStage ?? 0, 4))}></span>
								{/each}
							</span>
							{#if selectedItemKey === `kanji:${item.character}`}
								<span
									class="item-tooltip"
									role="status"
									style="left: {selectedItemPopupPosition?.left ?? 8}px; top: {selectedItemPopupPosition?.top ?? 8}px;"
								>{kanjiStatusLabel(item)}{#if kanjiUntilLabel(item)}<br />{kanjiUntilLabel(item)}{/if}</span>
							{/if}
						</button>
					{/each}
				</div>
				<p class="level-up-requirement">
					<strong>{Math.max(0, requiredGuruKanji - guruKanjiCount)}</strong>
					more kanji need to reach Guru to level up.
				</p>
			</section>
		{/if}
		{#if upcomingReviewBatches !== undefined}
			<section class="upcoming-reviews" aria-labelledby="upcoming-reviews-heading">
				<div class="upcoming-reviews-heading">
					<h2 id="upcoming-reviews-heading">Upcoming reviews</h2>
					<p>
						{totalUpcomingReviews === null
							? 'Next 24 hours'
							: `${totalUpcomingReviews} scheduled in the next 24 hours`}
					</p>
				</div>
				{#if hourlyUpcomingReviews.some((hour) => hour.count > 0)}
					<div class="hourly-review-grid">
						{#each hourlyUpcomingReviews.filter((hour) => hour.count > 0) as hour (hour.start.getTime())}
							<button
								type="button"
								class="hourly-review-slot"
								class:selected={selectedUpcomingHour === hour.start.getTime()}
								aria-expanded={selectedUpcomingHour === hour.start.getTime()}
								onclick={() => void toggleUpcomingReviewItems(hour)}
							>
								<time datetime={hour.start.toISOString()}>{formatHour(hour.start)}</time>
								<strong>{hour.count}</strong>
							</button>
						{/each}
					</div>
				{:else}
					<p class="muted">No reviews are scheduled in the next 24 hours.</p>
				{/if}
				{#if selectedUpcomingHour !== null}
					<div class="upcoming-subjects">
						{#if upcomingSubjectsLoading}
							<p class="muted">Loading review batch items...</p>
						{:else if upcomingSubjectsError}
							<p class="error" role="status">{upcomingSubjectsError}</p>
						{:else}
							<h3>Review batch items</h3>
							<div class="upcoming-subject-grid">
								{#each upcomingSubjects as subject (subject.id)}
									<a href={subjectPath(subject)} class="upcoming-subject">
										<strong lang="ja">{subject.data.characters ?? subject.data.slug}</strong>
										<span>{primaryMeaning(subject)}</span>
									</a>
								{/each}
							</div>
						{/if}
					</div>
				{/if}
			</section>
		{/if}

		<section class="review-forecast" aria-labelledby="review-forecast-heading">
			<div class="review-forecast-heading">
				<div>
					<h2 id="review-forecast-heading">Daily review forecast</h2>
					<p>Estimated queue size over the next {forecastHorizonDays} days.</p>
				</div>
				<div class="forecast-controls">
					<label class="forecast-window-control" for="forecast-window-days">
						<span>Estimate window</span>
						<select id="forecast-window-days" bind:value={forecastHorizonDays}>
							{#each FORECAST_WINDOW_DAYS as days}
								<option value={days}>{days} days</option>
							{/each}
						</select>
					</label>
					<label class="new-lessons-control" for="new-lessons-per-day">
						<span>New lessons / day</span>
						<input
							id="new-lessons-per-day"
							type="number"
							min="0"
							max="100"
							step="1"
							bind:value={newLessonsPerDay}
							onchange={(event) => persistNewLessonsPerDay(Number(event.currentTarget.value))}
							disabled={forecastLoading && !dailyReviewForecast}
						/>
					</label>
				</div>
			</div>
			{#if forecastLoading && !dailyReviewForecast}
				<p class="muted" role="status">Estimating review load...</p>
			{:else if forecastError && !dailyReviewForecast}
				<p class="error" role="status">{forecastError}</p>
				<button type="button" onclick={() => void loadDailyReviewForecast(true)}>Retry</button>
			{:else if !dailyReviewForecast}
				<p class="muted">
					{typeof navigator !== 'undefined' && !navigator.onLine
						? 'Connect once to estimate future review load from your assignments.'
						: 'Review forecast will appear after your assignments load.'}
				</p>
			{:else}
				<div class="forecast-summary">
					<div>
						<span>Average reviews / day</span>
						<p>
							{#if dailyReviewForecast.newLessonsPerDay > 0}
								~{dailyReviewForecast.averageExistingDailyReviews} from current queue +
								~{Math.round((dailyReviewForecast.averageDailyReviews - dailyReviewForecast.averageExistingDailyReviews) * 10) / 10}
								from {dailyReviewForecast.newLessonsPerDay} new lesson{dailyReviewForecast.newLessonsPerDay === 1 ? '' : 's'}/day
							{:else}
								Current scheduled items only — raise new lessons/day to see how the load grows
							{/if}
						</p>
					</div>
					<strong>~{dailyReviewForecast.averageDailyReviews}</strong>
				</div>
				<p class="forecast-peak muted">
					Peak day ~{dailyReviewForecast.peakDailyReviews} review{dailyReviewForecast.peakDailyReviews === 1 ? '' : 's'}
					· {dailyReviewForecast.totalReviews} total over {dailyReviewForecast.horizonDays} days
				</p>
				<p class="forecast-accuracy muted">
					Accuracy {dailyReviewForecast.accuracyPercent}%{dailyReviewForecast.accuracySource === 'fallback' ? ' assumed' : ''}
					→ ~{dailyReviewForecast.projectedAccuracyPercent}% by the end of this window
				</p>
				<!-- svelte-ignore a11y_no_noninteractive_tabindex (The scroll region needs keyboard focus.) -->
				<div
					class="forecast-chart-viewport"
					role="region"
					tabindex="0"
					aria-label="Scrollable daily review forecast"
				>
					<div
						class="forecast-chart"
						role="img"
						aria-label="Projected reviews per day for the next {forecastHorizonDays} days"
						style="--forecast-day-count: {dailyReviewForecast.days.length}"
					>
						{#each dailyReviewForecast.days as day, index (day.dayKey)}
							<div class="forecast-day" title="{formatForecastDayLabel(day.start, index)}: {day.total} reviews ({day.existing} current, {day.fromNewLessons} from new lessons)">
								<div class="forecast-bar-track" aria-hidden="true">
									<div
										class="forecast-bar-stack"
										style="height: {forecastPeak ? (day.total / forecastPeak) * 100 : 0}%"
									>
										{#if day.fromNewLessons > 0}
											<span
												class="forecast-bar from-new"
												style="flex: {day.fromNewLessons} 1 0"
											></span>
										{/if}
										{#if day.existing > 0}
											<span
												class="forecast-bar existing"
												style="flex: {day.existing} 1 0"
											></span>
										{/if}
									</div>
								</div>
								<strong>{day.total}</strong>
								<span>{formatForecastDayLabel(day.start, index)}</span>
							</div>
						{/each}
					</div>
				</div>
				<p class="forecast-legend muted">
					<span class="legend-swatch existing" aria-hidden="true"></span> Current queue
					<span class="legend-swatch from-new" aria-hidden="true"></span> From new lessons
				</p>
				<p class="forecast-note muted">
					Today combines your exact due queue with reviews scheduled later today. Future review attempts account for your lifetime correct accuracy and gradually improve toward 95% when you review every day. New items use your current level’s SRS intervals.
				</p>
			{/if}
		</section>

		{#if weakestItems}
			<section class="weakest-items" aria-labelledby="weakest-items-heading">
				<div class="level-kanji-heading">
					<h2 id="weakest-items-heading">Weakest items</h2>
					<button
						type="button"
						class="weakest-toggle"
						aria-expanded={weakestExpanded}
						aria-controls="weakest-items-list"
						onclick={() => (weakestExpanded = !weakestExpanded)}
					>
						<span>Lowest lifetime accuracy</span>
						<span class="weakest-chevron" class:open={weakestExpanded} aria-hidden="true">▾</span>
					</button>
				</div>
				{#if !weakestExpanded}
					<p class="muted weakest-collapsed-hint">
						{weakestItems.length === 0
							? 'No items are below 90% with enough answers yet.'
							: `${weakestItems.length} item${weakestItems.length === 1 ? '' : 's'} below 90%. Expand to see them.`}
					</p>
				{:else if weakestItems.length === 0}
					<p class="muted" id="weakest-items-list">No items are below 90% with enough answers yet.</p>
				{:else}
					<ul class="weakest-list" id="weakest-items-list">
						{#each weakestItems as item (item.subjectId)}
							<li>
								<a class="weakest-row" href={subjectPath(item.subject)}>
									<span class="weakest-glyph" lang="ja">
										{#if item.subject.data.characters}
											{item.subject.data.characters}
										{:else if subjectImageUrl(item.subject)}
											<img class="weakest-image" src={subjectImageUrl(item.subject)} alt="" />
										{:else}
											{item.subject.data.slug}
										{/if}
									</span>
									<span class="weakest-copy">
										<strong>{primaryMeaning(item.subject)}</strong>
										<span>
											{subjectTypeLabel(item.subject)} · {item.incorrect} missed / {item.total}
										</span>
									</span>
									<strong class="weakest-rate">{item.accuracyPercent}%</strong>
								</a>
							</li>
						{/each}
					</ul>
				{/if}
			</section>
		{/if}
	{/if}
</div>
{/if}

<style>
	/* The app.html script sets data-signed-in before first paint, so signed-in users never see the landing page. */
	:global(html[data-signed-in]) .guest-only {
		display: none;
	}

	.daily-review-activity {
		margin-left: 0.35rem;
		color: var(--muted);
	}

	.next-review-batch {
		margin-left: 0.35rem;
		color: var(--muted);
	}

	.next-review-batch time {
		font-variant-numeric: tabular-nums;
		font-weight: 700;
	}

	.level-kanji {
		margin-top: 2rem;
		padding-top: 1rem;
		border-top: 1px solid var(--border);
	}

	.weakest-items {
		width: 100%;
		margin-top: 2rem;
		padding-top: 1rem;
		border-top: 1px solid var(--border);
	}

	.weakest-toggle {
		display: inline-flex;
		align-items: center;
		gap: 0.4rem;
		padding: 0.25rem 0.5rem;
		border: 1px solid var(--border);
		border-radius: 999px;
		background: var(--surface);
		color: var(--muted);
		font: inherit;
		font-size: 0.8rem;
		cursor: pointer;
	}

	.weakest-toggle:hover,
	.weakest-toggle:focus-visible {
		border-color: var(--accent);
		color: var(--text);
	}

	.weakest-chevron {
		display: inline-block;
		transition: transform 0.15s ease;
	}

	.weakest-chevron.open {
		transform: rotate(180deg);
	}

	.weakest-collapsed-hint {
		margin: 0;
		font-size: 0.85rem;
	}

	.weakest-list {
		display: grid;
		gap: 0.5rem;
		margin: 0;
		padding: 0;
		list-style: none;
	}

	.weakest-row {
		display: grid;
		grid-template-columns: 2.6rem minmax(0, 1fr) auto;
		align-items: center;
		gap: 0.75rem;
		padding: 0.65rem 0.75rem;
		border: 1px solid var(--border);
		border-radius: 8px;
		color: var(--text);
		text-decoration: none;
	}

	.weakest-row:hover,
	.weakest-row:focus-visible {
		border-color: var(--accent);
		text-decoration: none;
	}

	.weakest-glyph {
		display: grid;
		place-items: center;
		min-height: 2.2rem;
		font-size: 1.35rem;
		line-height: 1;
	}

	.weakest-image {
		width: 1.5rem;
		height: 1.5rem;
		object-fit: contain;
		filter: invert(var(--image-invert));
	}

	.weakest-copy {
		display: grid;
		gap: 0.15rem;
		min-width: 0;
	}

	.weakest-copy strong {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.weakest-copy span {
		overflow: hidden;
		color: var(--muted);
		font-size: 0.8rem;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.weakest-rate {
		color: #c084fc;
		font-variant-numeric: tabular-nums;
	}

	.review-forecast {
		margin-top: 2rem;
		padding-top: 1rem;
		border-top: 1px solid var(--border);
	}

	.review-forecast-heading {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: 1rem;
		margin-bottom: 0.75rem;
	}

	.review-forecast-heading h2 {
		margin: 0;
		font-size: 1rem;
	}

	.review-forecast-heading p {
		margin: 0.25rem 0 0;
		color: var(--muted);
		font-size: 0.9rem;
	}

	.forecast-controls {
		display: flex;
		align-items: flex-end;
		gap: 0.75rem;
	}

	.forecast-window-control,
	.new-lessons-control {
		display: grid;
		gap: 0.35rem;
		color: var(--muted);
		font-size: 0.8rem;
	}

	.forecast-window-control select,
	.new-lessons-control input {
		width: 5rem;
		padding: 0.5rem 0.65rem;
		border: 1px solid var(--border);
		border-radius: 6px;
		background: var(--surface);
		color: var(--text);
		font: inherit;
	}

	.forecast-window-control select {
		width: 7.25rem;
	}

	.forecast-summary {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		padding: 0.8rem 0;
		border-block: 1px solid var(--border);
	}

	.forecast-summary span {
		font-weight: 600;
	}

	.forecast-summary p {
		margin: 0.25rem 0 0;
		color: var(--muted);
		font-size: 0.8rem;
	}

	.forecast-summary strong {
		flex: 0 0 auto;
		font-size: 1.8rem;
		font-variant-numeric: tabular-nums;
	}

	.forecast-peak {
		margin: 0.5rem 0 0.85rem;
		font-size: 0.85rem;
	}

	.forecast-accuracy {
		margin: -0.45rem 0 0.85rem;
		font-size: 0.85rem;
	}

	.forecast-chart-viewport {
		max-width: 100%;
		overflow-x: auto;
		padding-bottom: 0.35rem;
		scrollbar-gutter: stable;
	}

	.forecast-chart-viewport:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}

	.forecast-chart {
		display: grid;
		grid-template-columns: repeat(var(--forecast-day-count), 2.75rem);
		gap: 0.45rem;
		align-items: end;
		width: max-content;
		min-width: 100%;
		min-height: 8.5rem;
	}

	.forecast-day {
		display: grid;
		grid-template-rows: 5.5rem auto auto;
		justify-items: center;
		gap: 0.2rem;
		min-width: 0;
		color: var(--muted);
		font-size: 0.7rem;
		text-align: center;
	}

	.forecast-day strong {
		color: var(--text);
		font-size: 0.85rem;
		font-variant-numeric: tabular-nums;
	}

	.forecast-bar-track {
		display: flex;
		align-items: flex-end;
		justify-content: center;
		width: 100%;
		height: 100%;
		padding: 0 0.2rem;
		border-bottom: 1px solid var(--border);
	}

	.forecast-bar-stack {
		display: flex;
		flex-direction: column;
		justify-content: flex-end;
		width: 70%;
		min-height: 0;
		overflow: hidden;
		border-radius: 3px 3px 0 0;
	}

	.forecast-bar {
		display: block;
		min-height: 0;
		width: 100%;
	}

	.forecast-bar.existing {
		background: var(--accent);
	}

	.forecast-bar.from-new {
		background: color-mix(in srgb, var(--accent) 40%, var(--surface-alt));
	}

	.forecast-legend {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem 0.85rem;
		margin: 0.85rem 0 0;
		font-size: 0.8rem;
	}

	.legend-swatch {
		display: inline-block;
		width: 0.7rem;
		height: 0.7rem;
		border-radius: 2px;
		vertical-align: -0.1rem;
	}

	.legend-swatch.existing {
		background: var(--accent);
	}

	.legend-swatch.from-new {
		background: color-mix(in srgb, var(--accent) 35%, var(--surface-alt));
	}

	.forecast-note {
		margin: 0.5rem 0 0;
		font-size: 0.8rem;
	}

	.upcoming-reviews {
		margin-top: 2rem;
		padding-top: 1rem;
		border-top: 1px solid var(--border);
	}

	.upcoming-reviews-heading {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: 1rem;
		margin-bottom: 0.75rem;
	}

	.upcoming-reviews-heading h2,
	.upcoming-reviews-heading p {
		margin: 0;
	}

	.upcoming-reviews-heading h2 {
		font-size: 1rem;
	}

	.upcoming-reviews-heading p {
		color: var(--muted);
		font-size: 0.9rem;
	}

	.hourly-review-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(3.5rem, 1fr));
		gap: 0.5rem;
	}

	.hourly-review-slot {
		display: grid;
		gap: 0.25rem;
		padding: 0.5rem;
		border: 1px solid var(--border);
		border-radius: 4px;
		background: var(--surface);
		color: var(--muted);
		font: inherit;
		font-size: 0.75rem;
		text-align: left;
	}

	.hourly-review-slot strong {
		color: var(--text);
		font-size: 1rem;
	}

	.hourly-review-slot.selected {
		background: var(--surface-alt);
	}

	@media (hover: hover) {
		.hourly-review-slot:hover:not(:disabled) {
			border-color: var(--accent-hover);
			background: var(--surface-alt);
		}
	}

	.upcoming-subjects {
		margin-top: 1rem;
		padding-top: 1rem;
		border-top: 1px solid var(--border);
	}

	.upcoming-subjects h3 {
		margin: 0 0 0.75rem;
		font-size: 0.9rem;
	}

	.upcoming-subject-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(8rem, 1fr));
		gap: 0.5rem;
	}

	.upcoming-subject {
		display: flex;
		flex-direction: column;
		gap: 0.15rem;
		min-width: 0;
		padding: 0.5rem;
		border: 1px solid var(--border);
		border-radius: 4px;
		color: var(--text);
		text-decoration: none;
	}

	.upcoming-subject:hover,
	.upcoming-subject:focus-visible {
		border-color: var(--accent);
		text-decoration: none;
	}

	.upcoming-subject strong {
		font-size: 1.1rem;
	}

	.upcoming-subject span {
		overflow: hidden;
		color: var(--muted);
		font-size: 0.8rem;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.level-kanji-heading {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: 1rem;
		margin-bottom: 0.75rem;
	}

	.level-kanji-heading h2,
	.level-kanji-heading p {
		margin: 0;
	}

	.level-kanji-heading h2 {
		font-size: 1rem;
	}

	.level-kanji-heading p {
		color: var(--muted);
		font-size: 0.9rem;
	}

	.radical-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(2.75rem, 1fr));
		gap: 0.65rem 0.75rem;
		max-width: 44rem;
	}

	.radical-item {
		position: relative;
		display: grid;
		justify-items: center;
		gap: 0.4rem;
		color: var(--text);
		text-decoration: none;
	}

	.radical-item:hover .radical-glyph,
	.radical-item:focus-visible .radical-glyph {
		border-color: var(--accent);
	}

	.radical-item:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 3px;
	}

	.radical-glyph {
		display: grid;
		place-items: center;
		width: 2.75rem;
		aspect-ratio: 1;
		border: 1px solid var(--border);
		border-radius: 4px;
		font-size: 1.5rem;
		overflow: hidden;
	}

	.radical-image {
		width: 64%;
		height: 64%;
		filter: invert(var(--image-invert));
	}

	.kanji-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(2.75rem, 1fr));
		gap: 0.65rem 0.75rem;
		max-width: 44rem;
	}

	.kanji-item {
		position: relative;
		display: grid;
		justify-items: center;
		gap: 0.4rem;
		min-width: 0;
		padding: 0;
		border: 0;
		background: transparent;
		color: inherit;
		font: inherit;
		cursor: pointer;
	}

	.kanji-item:focus-visible .kanji-character {
		border-color: var(--accent);
	}

	.kanji-item:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 3px;
	}

	:is(.radical-item, .kanji-item):not([aria-expanded='true']):focus-visible::after,
	:is(.radical-item, .kanji-item):not([aria-expanded='true']):hover::after,
	.item-tooltip {
		position: absolute;
		z-index: 2;
		left: 50%;
		bottom: calc(100% + 0.35rem);
		width: max-content;
		max-width: min(16rem, 75vw);
		padding: 0.35rem 0.5rem;
		border: 1px solid var(--border);
		border-radius: 4px;
		background: var(--surface);
		color: var(--text);
		font-size: 0.8rem;
		line-height: 1.3;
		text-align: center;
		white-space: pre-line;
		transform: translateX(-50%);
		box-shadow: 0 2px 8px rgb(0 0 0 / 18%);
	}

	:is(.radical-item, .kanji-item):not([aria-expanded='true']):focus-visible::after {
		content: attr(data-tooltip);
	}

	:is(.radical-item, .kanji-item):not([aria-expanded='true'])[data-until]:focus-visible::after {
		content: attr(data-tooltip) '\A' attr(data-until);
	}

	@media (hover: hover) and (pointer: fine) {
		:is(.radical-item, .kanji-item):hover {
			z-index: 3;
		}

		.kanji-item:hover .kanji-character {
			border-color: var(--accent);
		}

		:is(.radical-item, .kanji-item):not([aria-expanded='true']):hover::after {
			content: attr(data-tooltip);
		}

		:is(.radical-item, .kanji-item):not([aria-expanded='true'])[data-until]:hover::after {
			content: attr(data-tooltip) '\A' attr(data-until);
		}
	}

	.item-tooltip {
		position: fixed;
		z-index: 10;
		left: auto;
		top: auto;
		bottom: auto;
		transform: none;
	}

	/* Locked kanji are dimmed; the tooltip and popup stay at full strength. */
	.kanji-item.kanji-locked .kanji-character,
	.kanji-item.kanji-locked .stage-track {
		opacity: 0.35;
	}

	.kanji-character {
		display: grid;
		place-items: center;
		width: 2.75rem;
		aspect-ratio: 1;
		border: 1px solid var(--border);
		border-radius: 4px;
		font-size: 1.5rem;
	}

	.stage-track {
		display: grid;
		grid-template-columns: repeat(5, 1fr);
		gap: 2px;
		width: 2.75rem;
	}

	.stage-track span {
		height: 3px;
		border-radius: 1px;
		background: var(--border);
	}

	.stage-track span.filled {
		background: var(--accent);
	}

	.dashboard-skeleton {
		margin-top: 1rem;
	}

	.skeleton {
		display: block;
		background: linear-gradient(90deg, var(--surface-alt) 25%, var(--border) 50%, var(--surface-alt) 75%);
		background-size: 200% 100%;
		border-radius: 6px;
		animation: skeleton-shimmer 1.4s ease-in-out infinite;
	}

	.skeleton-title {
		width: min(16rem, 70%);
		height: 2rem;
	}

	.skeleton-line {
		width: min(26rem, 90%);
		height: 1rem;
		margin-top: 0.75rem;
	}

	.skeleton-heading {
		width: 9rem;
		height: 1.1rem;
	}

	.skeleton-small {
		width: 5rem;
		height: 0.9rem;
	}

	.skeleton-tile {
		width: 2.75rem;
		aspect-ratio: 1;
		justify-self: start;
	}

	@keyframes skeleton-shimmer {
		from {
			background-position: 200% 0;
		}
		to {
			background-position: -200% 0;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.skeleton {
			animation: none;
		}
	}

	.error {
		color: var(--bad);
	}

	.muted {
		color: var(--muted);
	}
</style>
