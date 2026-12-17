import { browser } from '$app/environment';
import type { ReviewCard, WKAssignment, WKLevelProgression, WKReviewStatistic, WKSubject, WKUser } from './types';
import { calculateDailyReviewActivity, type DailyReviewActivity } from './daily-review-activity';
import { primaryMeaning, subjectImageUrl } from './matching';
import {
	WEAKEST_PERCENTAGE_LESS_THAN,
	rankWeakestStatistics,
	weakestItemsFromStatistics,
	type WeakestItem
} from './weakest-items';

const BASE_URL = 'https://api.wanikani.com/v2';
const SUBJECT_CACHE_NAME = 'wk-flash-wanikani-subjects-v1';
const SUBJECT_CACHE_TTL = 24 * 60 * 60 * 1000;
const JLPT_ASSIGNMENTS_CACHE_TTL = 5 * 60 * 1000;
const MAX_RATE_LIMIT_RETRIES = 2;
const REVIEW_QUEUE_CACHE_PATH = '/__wk-flash-cache/review-queue';
const JLPT_PROGRESS_CACHE_PATH = '/__wk-flash-cache/jlpt-progress-v3';
const PAGE_DATA_CACHE_PATH = '/__wk-flash-cache/page-data';
export const REVIEW_QUEUE_FRESH_MS = 60 * 1000;
const PAGE_DATA_CACHE_TTL = 2 * 60 * 1000;
let pageDataCacheEpoch = 0;

interface CachedJLPTProgressData {
	userId: string;
	maxAccessibleLevel: number;
	maxSubjectLevel: number;
	subjectsFetchedAt: number;
	assignmentsFetchedAt: number;
	subjects: WKSubject[];
	assignments: WKAssignment[];
}

interface JLPTProgressData {
	kanji: { subjects: WKSubject[]; assignments: WKAssignment[] };
	vocabulary: { subjects: WKSubject[]; assignments: WKAssignment[] };
	activitySubjects: WKSubject[];
	activityAssignments: WKAssignment[];
	reviewStatistics: WKReviewStatistic[] | null;
	levelProgressions: WKLevelProgression[] | null;
	currentLevel: number;
	maxAccessibleLevel: number;
	maxSubjectLevel: number;
}

export interface NextReviewBatch {
	availableAt: string;
	count: number;
	subjectIds: number[];
}

export interface LessonCard {
	assignmentId: number;
	subject: WKSubject;
}

export interface CachedReviewQueue {
	fetchedAt: number;
	cards: ReviewCard[];
	reviewCount?: number;
	nextReviewBatch?: NextReviewBatch | null;
	upcomingReviewBatches?: NextReviewBatch[];
	weakestItems?: WeakestItem[] | null;
	dailyReviewActivity?: DailyReviewActivity | null;
	user: WKUser;
}

export class WaniKaniError extends Error {
	status: number;
	constructor(message: string, status: number) {
		super(message);
		this.status = status;
		this.name = 'WaniKaniError';
	}
}

export interface ReviewStageResult {
	startingSrsStage: number | null;
	endingSrsStage: number | null;
}

function retryDelay(response: Response, retryCount: number): number {
	const retryAfter = response.headers.get('Retry-After');
	if (retryAfter) {
		const seconds = Number(retryAfter);
		if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
		const retryAt = Date.parse(retryAfter);
		if (Number.isFinite(retryAt)) return Math.max(0, retryAt - Date.now());
	}

	const resetAt = Number(response.headers.get('RateLimit-Reset'));
	if (Number.isFinite(resetAt) && resetAt > 0) {
		return Math.max(0, resetAt * 1000 - Date.now());
	}
	return 1000 * 2 ** retryCount;
}

async function wkFetchResponse(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
	for (let retryCount = 0; ; retryCount++) {
		const response = await fetch(input, init);
		if (response.status !== 429 || retryCount >= MAX_RATE_LIMIT_RETRIES) return response;
		await new Promise((resolve) => setTimeout(resolve, retryDelay(response, retryCount)));
	}
}

function requestPath(input: RequestInfo | URL): string {
	const value = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
	const url = new URL(value, BASE_URL);
	return `${url.pathname}${url.search}`;
}

async function apiError(response: Response, input: RequestInfo | URL): Promise<WaniKaniError> {
	const body = (await response.text()).trim().slice(0, 500);
	const detail = body ? `: ${body}` : '';
	return new WaniKaniError(`WaniKani API ${requestPath(input)} returned ${response.status}${detail}`, response.status);
}

async function openSubjectCache(): Promise<Cache | null> {
	if (!browser || !('caches' in globalThis)) return null;
	try {
		return await caches.open(SUBJECT_CACHE_NAME);
	} catch {
		return null;
	}
}

function subjectCacheRequest(subjectId: number): Request {
	return new Request(new URL(`/__wk-flash-cache/subjects/${subjectId}`, location.origin));
}

function reviewQueueCacheRequest(): Request {
	return new Request(new URL(REVIEW_QUEUE_CACHE_PATH, location.origin));
}

function jlptProgressCacheRequest(): Request {
	return new Request(new URL(JLPT_PROGRESS_CACHE_PATH, location.origin));
}

async function pageDataCacheRequest(apiToken: string, page: string): Promise<Request | null> {
	if (!browser || !globalThis.crypto?.subtle) return null;
	try {
		const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(apiToken));
		const key = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
		return new Request(new URL(`${PAGE_DATA_CACHE_PATH}/${key}/${page}`, location.origin));
	} catch {
		return null;
	}
}

async function getCachedPageData<T>(
	apiToken: string,
	page: string,
	isValue: (value: unknown) => value is T
): Promise<TimedCacheEntry<T> | null> {
	const cache = await openSubjectCache();
	const request = await pageDataCacheRequest(apiToken, page);
	if (!cache || !request) return null;
	try {
		const response = await cache.match(request);
		if (!response) return null;
		const snapshot = (await response.json()) as { fetchedAt?: unknown; value?: unknown };
		if (
			typeof snapshot.fetchedAt !== 'number' ||
			Date.now() - snapshot.fetchedAt < 0 ||
			Date.now() - snapshot.fetchedAt >= PAGE_DATA_CACHE_TTL ||
			!isValue(snapshot.value)
		) {
			await cache.delete(request);
			return null;
		}
		return { fetchedAt: snapshot.fetchedAt, value: snapshot.value };
	} catch {
		return null;
	}
}

async function cachePageData<T>(apiToken: string, page: string, value: T, fetchedAt: number): Promise<void> {
	const cache = await openSubjectCache();
	const request = await pageDataCacheRequest(apiToken, page);
	if (!cache || !request) return;
	try {
		await cache.put(
			request,
			new Response(JSON.stringify({ fetchedAt, value }), {
				headers: { 'Content-Type': 'application/json' }
			})
		);
	} catch {
		// Page data remains available in memory if persistent caching fails.
	}
}

async function clearCachedPageData(cache: Cache): Promise<void> {
	const requests = await cache.keys();
	await Promise.all(
		requests
			.filter((request) => new URL(request.url).pathname.startsWith(`${PAGE_DATA_CACHE_PATH}/`))
			.map((request) => cache.delete(request))
	);
}

async function getCachedJLPTProgressData(cache: Cache | null): Promise<CachedJLPTProgressData | null> {
	if (!cache) return null;
	try {
		const response = await cache.match(jlptProgressCacheRequest());
		if (!response) return null;
		const snapshot = (await response.json()) as CachedJLPTProgressData;
		if (
			typeof snapshot.userId !== 'string' ||
			!Number.isInteger(snapshot.maxAccessibleLevel) ||
			!Number.isInteger(snapshot.maxSubjectLevel) ||
			!Number.isFinite(snapshot.subjectsFetchedAt) ||
			!Number.isFinite(snapshot.assignmentsFetchedAt) ||
			!Array.isArray(snapshot.subjects) ||
			!Array.isArray(snapshot.assignments)
		) return null;
		return snapshot;
	} catch {
		return null;
	}
}

async function cacheJLPTProgressData(
	cache: Cache | null,
	snapshot: CachedJLPTProgressData
): Promise<void> {
	if (!cache) return;
	try {
		await cache.put(
			jlptProgressCacheRequest(),
			new Response(JSON.stringify(snapshot), { headers: { 'Content-Type': 'application/json' } })
		);
	} catch {
		// Analytics should still work when the browser cache is unavailable or full.
	}
}

async function invalidateCachedJLPTAssignments(): Promise<void> {
	clearMemoryPageDataCaches();
	const cache = await openSubjectCache();
	if (!cache) return;
	try {
		await clearCachedPageData(cache);
		const request = jlptProgressCacheRequest();
		const response = await cache.match(request);
		if (!response) return;
		const snapshot = (await response.json()) as CachedJLPTProgressData;
		if (!Array.isArray(snapshot.assignments)) return;
		await cache.put(
			request,
			new Response(JSON.stringify({ ...snapshot, assignmentsFetchedAt: 0 }), {
				headers: { 'Content-Type': 'application/json' }
			})
		);
	} catch {
		// A cache failure should not interrupt review submission.
	}
}

export async function getCachedReviewQueue(): Promise<CachedReviewQueue | null> {
	const cache = await openSubjectCache();
	if (!cache) return null;
	try {
		const response = await cache.match(reviewQueueCacheRequest());
		if (!response) return null;
		const snapshot = (await response.json()) as CachedReviewQueue;
		if (
			!Number.isFinite(snapshot.fetchedAt) ||
			typeof snapshot.user?.username !== 'string' ||
			!Array.isArray(snapshot.cards) ||
			!snapshot.cards.every(
				(card) => typeof card?.assignmentId === 'number' && typeof card.subject?.data === 'object'
			) ||
			(snapshot.nextReviewBatch !== undefined &&
				snapshot.nextReviewBatch !== null &&
				(typeof snapshot.nextReviewBatch.availableAt !== 'string' ||
					!Number.isFinite(Date.parse(snapshot.nextReviewBatch.availableAt)) ||
					!Number.isInteger(snapshot.nextReviewBatch.count) ||
					snapshot.nextReviewBatch.count < 0)) ||
			(snapshot.upcomingReviewBatches !== undefined &&
				(!Array.isArray(snapshot.upcomingReviewBatches) ||
					!snapshot.upcomingReviewBatches.every(
						(batch) =>
							typeof batch?.availableAt === 'string' &&
							Number.isFinite(Date.parse(batch.availableAt)) &&
							Number.isInteger(batch.count) &&
						batch.count >= 0 &&
						Array.isArray(batch.subjectIds) &&
						batch.subjectIds.every((id) => Number.isInteger(id) && id > 0)
					))) ||
			(snapshot.weakestItems !== undefined &&
				snapshot.weakestItems !== null &&
				!isCachedWeakestItems(snapshot.weakestItems)) ||
			(snapshot.dailyReviewActivity !== undefined &&
				snapshot.dailyReviewActivity !== null &&
				(!Number.isInteger(snapshot.dailyReviewActivity.count) ||
					snapshot.dailyReviewActivity.count < 0))
		) {
			return null;
		}
		return snapshot;
	} catch {
		return null;
	}
}

function isCachedWeakestItems(value: unknown): value is WeakestItem[] {
	return (
		Array.isArray(value) &&
		value.every(
			(item) =>
				Number.isInteger(item?.subjectId) &&
				item.subjectId > 0 &&
				typeof item.subject?.data === 'object' &&
				Number.isInteger(item.incorrect) &&
				item.incorrect >= 0 &&
				Number.isInteger(item.total) &&
				item.total > 0 &&
				Number.isInteger(item.accuracyPercent) &&
				item.accuracyPercent >= 0 &&
				item.accuracyPercent <= 100
		)
	);
}

export async function clearCachedReviewQueue(): Promise<void> {
	clearMemoryPageDataCaches();
	const cache = await openSubjectCache();
	if (!cache) return;
	try {
		await cache.delete(reviewQueueCacheRequest());
		await clearCachedPageData(cache);
	} catch {
		// Cache cleanup should not prevent changing API keys.
	}
}

async function cacheReviewQueue(
	cards: ReviewCard[],
	user: WKUser,
	reviewCount: number,
	nextReviewBatch?: NextReviewBatch | null,
	weakestItems?: WeakestItem[] | null,
	upcomingReviewBatches?: NextReviewBatch[],
	dailyReviewActivity?: DailyReviewActivity | null
): Promise<void> {
	const cache = await openSubjectCache();
	if (!cache) return;
	try {
		const previous = nextReviewBatch === undefined ||
			weakestItems === undefined ||
			upcomingReviewBatches === undefined ||
			dailyReviewActivity === undefined
			? await getCachedReviewQueue()
			: null;
		const cachedNextReviewBatch = nextReviewBatch === undefined ? previous?.nextReviewBatch : nextReviewBatch;
		const cachedWeakestItems = weakestItems === undefined ? previous?.weakestItems : weakestItems;
		const cachedDailyReviewActivity = dailyReviewActivity === undefined
			? previous?.dailyReviewActivity
			: dailyReviewActivity;
		const cachedUpcomingReviewBatches = upcomingReviewBatches === undefined
			? previous?.upcomingReviewBatches
			: upcomingReviewBatches;
		await cache.put(
			reviewQueueCacheRequest(),
			new Response(JSON.stringify({
				fetchedAt: Date.now(),
				cards,
				reviewCount,
				user,
				...(cachedNextReviewBatch !== undefined ? { nextReviewBatch: cachedNextReviewBatch } : {}),
				...(cachedWeakestItems !== undefined ? { weakestItems: cachedWeakestItems } : {}),
				...(cachedDailyReviewActivity !== undefined ? { dailyReviewActivity: cachedDailyReviewActivity } : {}),
				...(cachedUpcomingReviewBatches !== undefined
					? { upcomingReviewBatches: cachedUpcomingReviewBatches }
					: {})
			} satisfies CachedReviewQueue), {
				headers: { 'Content-Type': 'application/json' }
			})
		);
	} catch {
		// A full cache should not prevent online reviews.
	}
}

export async function removeCachedReviewCard(assignmentId: number): Promise<void> {
	const cache = await openSubjectCache();
	if (!cache) return;
	try {
		const request = reviewQueueCacheRequest();
		const response = await cache.match(request);
		if (response) {
			const snapshot = (await response.json()) as CachedReviewQueue;
			if (Array.isArray(snapshot.cards)) {
				const cards = snapshot.cards.filter((card) => card.assignmentId !== assignmentId);
				await cache.put(
					request,
					new Response(
						JSON.stringify({
							...snapshot,
							cards,
							reviewCount: cards.length
						}),
						{ headers: { 'Content-Type': 'application/json' } }
					)
				);
			}
		}
		await invalidateCachedJLPTAssignments();
	} catch {
		// A cache failure should not interrupt review submission.
	}
}

async function cacheSubject(cache: Cache | null, subject: WKSubject): Promise<void> {
	if (!cache) return;
	try {
		await cache.put(
			subjectCacheRequest(subject.id),
			new Response(JSON.stringify(subject), {
				headers: {
					'Content-Type': 'application/json',
					'X-WK-Flash-Cached-At': String(Date.now())
				}
			})
		);
	} catch {
		// Reviews continue to work when browser caching is unavailable or full.
	}
}

async function wkFetch<T>(path: string, apiToken: string): Promise<T> {
	const res = await wkFetchResponse(`${BASE_URL}${path}`, {
		headers: {
			Authorization: `Bearer ${apiToken}`,
			'Wanikani-Revision': '20170710'
		}
	});
	if (!res.ok) {
		if (res.status === 401) throw new WaniKaniError('Invalid API key.', 401);
		if (res.status === 429) throw new WaniKaniError('WaniKani rate limit reached. Please try again shortly.', 429);
		throw await apiError(res, `${BASE_URL}${path}`);
	}
	return res.json() as Promise<T>;
}

/** Follows the `pages.next_url` field WaniKani uses for pagination, collecting all `data` entries. */
async function wkFetchAllPages<T>(path: string, apiToken: string): Promise<T[]> {
	const results: T[] = [];
	let nextUrl: string | null = `${BASE_URL}${path}`;

	while (nextUrl) {
		const res: Response = await wkFetchResponse(nextUrl, {
			headers: {
				Authorization: `Bearer ${apiToken}`,
				'Wanikani-Revision': '20170710'
			}
		});
		if (!res.ok) {
			if (res.status === 401) throw new WaniKaniError('Invalid API key.', 401);
			if (res.status === 429) throw new WaniKaniError('WaniKani rate limit reached. Please try again shortly.', 429);
			throw await apiError(res, nextUrl);
		}
		const json: { data: T[]; pages: { next_url: string | null } } = await res.json();
		results.push(...json.data);
		nextUrl = json.pages?.next_url ?? null;
	}

	return results;
}

export async function getUser(apiToken: string): Promise<WKUser> {
	const json = await wkFetch<{ data: WKUser }>('/user', apiToken);
	return json.data;
}

export async function getAssignment(apiToken: string, assignmentId: number): Promise<WKAssignment> {
	const json = await wkFetch<{ data: WKAssignment }>(`/assignments/${assignmentId}`, apiToken);
	return json.data;
}

function accessibleLevels(maxAccessibleLevel: number): string {
	return Array.from({ length: maxAccessibleLevel }, (_, index) => index + 1).join(',');
}

async function getAssignmentsBySubjectIds(apiToken: string, subjectIds: number[]): Promise<WKAssignment[]> {
	const assignments: WKAssignment[] = [];
	const uniqueIds = [...new Set(subjectIds.filter((id) => Number.isInteger(id) && id > 0))];
	for (let index = 0; index < uniqueIds.length; index += 100) {
		const ids = uniqueIds.slice(index, index + 100).join(',');
		assignments.push(...await wkFetchAllPages<WKAssignment>(`/assignments?subject_ids=${ids}`, apiToken));
	}
	return assignments.filter((assignment) => assignment.data.hidden !== true);
}

export async function getReviewAssignments(apiToken: string): Promise<WKAssignment[]> {
	return wkFetchAllPages<WKAssignment>('/assignments?immediately_available_for_review=true', apiToken);
}

async function fetchReviewSummary(apiToken: string): Promise<{
	currentSubjectIds: number[];
	upcoming: NextReviewBatch[];
}> {
	const summary = await wkFetch<{
		data: { reviews: { available_at: string; subject_ids: number[] }[] };
	}>('/summary', apiToken);
	const reviews = summary.data.reviews ?? [];
	const currentSubjectIds = reviews[0]?.subject_ids?.filter((id) => Number.isInteger(id) && id > 0) ?? [];
	const now = Date.now();
	const nextDay = now + 24 * 60 * 60 * 1000;
	const upcoming = reviews
		.slice(1)
		.filter((batch) => {
			const availableAt = Date.parse(batch.available_at);
			return batch.subject_ids.length > 0 && Number.isFinite(availableAt) && availableAt > now && availableAt <= nextDay;
		})
		.sort((left, right) => Date.parse(left.available_at) - Date.parse(right.available_at))
		.map((batch) => ({
			availableAt: batch.available_at,
			count: batch.subject_ids.length,
			subjectIds: batch.subject_ids
		}));
	return { currentSubjectIds, upcoming };
}

export async function getImmediatelyAvailableReviewAssignments(
	apiToken: string,
	assignmentIds: number[]
): Promise<WKAssignment[]> {
	const assignments: WKAssignment[] = [];
	const uniqueIds = [...new Set(assignmentIds)];
	for (let index = 0; index < uniqueIds.length; index += 100) {
		const ids = uniqueIds.slice(index, index + 100).join(',');
		assignments.push(...await wkFetchAllPages<WKAssignment>(
			`/assignments?ids=${ids}&immediately_available_for_review=true`,
			apiToken
		));
	}
	return assignments;
}

export async function getJLPTProgressData(
	apiToken: string,
	options: { includeForecastData?: boolean; includeReviewStatistics?: boolean; forceRefresh?: boolean } = {}
): Promise<JLPTProgressData> {
	const includeForecastData = options.includeForecastData ?? true;
	const includeReviewStatistics = options.includeReviewStatistics ?? includeForecastData;
	const cacheKey = `${apiToken}\u0000${includeForecastData ? 1 : 0}\u0000${includeReviewStatistics ? 1 : 0}`;
	const cached = jlptProgressDataCache.get(cacheKey);
	if (!options.forceRefresh && cached && Date.now() - cached.fetchedAt < PAGE_DATA_CACHE_TTL) {
		return cached.value;
	}
	const pending = jlptProgressDataRequests.get(cacheKey);
	if (pending) return pending;

	const requestEpoch = pageDataCacheEpoch;
	const page = `analytics-${includeForecastData ? 1 : 0}-${includeReviewStatistics ? 1 : 0}`;
	const request = (async () => {
		if (!options.forceRefresh) {
			const persisted = await getCachedPageData(apiToken, page, isJLPTProgressData);
			if (persisted) {
				if (requestEpoch === pageDataCacheEpoch) jlptProgressDataCache.set(cacheKey, persisted);
				return persisted.value;
			}
		}
		const value = await fetchJLPTProgressData(apiToken, { includeForecastData, includeReviewStatistics });
		if (requestEpoch === pageDataCacheEpoch) {
			const fetchedAt = Date.now();
			jlptProgressDataCache.set(cacheKey, { fetchedAt, value });
			void cachePageData(apiToken, page, value, fetchedAt);
		}
		return value;
	})()
		.finally(() => {
			if (jlptProgressDataRequests.get(cacheKey) === request) {
				jlptProgressDataRequests.delete(cacheKey);
			}
		});
	jlptProgressDataRequests.set(cacheKey, request);
	return request;
}

function isJLPTProgressData(value: unknown): value is JLPTProgressData {
	if (typeof value !== 'object' || value === null) return false;
	const data = value as Record<string, unknown>;
	return (
		typeof data.currentLevel === 'number' &&
		typeof data.maxAccessibleLevel === 'number' &&
		typeof data.maxSubjectLevel === 'number' &&
		Array.isArray(data.activitySubjects) &&
		Array.isArray(data.activityAssignments) &&
		(data.reviewStatistics === null || Array.isArray(data.reviewStatistics)) &&
		(data.levelProgressions === null || Array.isArray(data.levelProgressions)) &&
		typeof data.kanji === 'object' &&
		data.kanji !== null &&
		Array.isArray((data.kanji as Record<string, unknown>).subjects) &&
		Array.isArray((data.kanji as Record<string, unknown>).assignments) &&
		typeof data.vocabulary === 'object' &&
		data.vocabulary !== null &&
		Array.isArray((data.vocabulary as Record<string, unknown>).subjects) &&
		Array.isArray((data.vocabulary as Record<string, unknown>).assignments)
	);
}

async function fetchJLPTProgressData(
	apiToken: string,
	options: { includeForecastData?: boolean; includeReviewStatistics?: boolean } = {}
): Promise<JLPTProgressData> {
	const user = await getUser(apiToken);
	const maxAccessibleLevel = Math.min(user.level, user.subscription.max_level_granted);
	const maxSubjectLevel = user.subscription.max_level_granted;
	const subjectLevels = accessibleLevels(maxSubjectLevel);
	const assignmentLevels = accessibleLevels(maxAccessibleLevel);
	const cache = await openSubjectCache();
	const cached = await getCachedJLPTProgressData(cache);
	const matchingCache = cached?.userId === user.id && cached.maxSubjectLevel === maxSubjectLevel
		? cached
		: null;
	const subjectsAreFresh = matchingCache !== null && Date.now() - matchingCache.subjectsFetchedAt < SUBJECT_CACHE_TTL;
	const assignmentsAreFresh = matchingCache !== null && matchingCache.maxAccessibleLevel === maxAccessibleLevel &&
		Date.now() - matchingCache.assignmentsFetchedAt < JLPT_ASSIGNMENTS_CACHE_TTL;
	const types = 'radical,kanji,vocabulary,kana_vocabulary';
	const includeForecastData = options.includeForecastData ?? true;
	const includeReviewStatistics = options.includeReviewStatistics ?? includeForecastData;
	const [subjects, assignments, reviewStatistics, levelProgressions] = await Promise.all([
		subjectsAreFresh
			? Promise.resolve(matchingCache.subjects)
			: wkFetchAllPages<WKSubject>(`/subjects?types=${types}&levels=${subjectLevels}`, apiToken),
		assignmentsAreFresh
			? Promise.resolve(matchingCache.assignments)
			: wkFetchAllPages<WKAssignment>(`/assignments?subject_types=${types}&levels=${assignmentLevels}`, apiToken),
		includeReviewStatistics
			? wkFetchAllPages<WKReviewStatistic>('/review_statistics', apiToken).catch((error: unknown) => {
				console.warn('Could not load WaniKani review statistics.', error);
				return null;
			})
			: Promise.resolve(null),
		includeForecastData
			? wkFetchAllPages<WKLevelProgression>('/level_progressions', apiToken).catch((error: unknown) => {
				console.warn('Could not load WaniKani level progressions.', error);
				return null;
			})
			: Promise.resolve(null)
	]);
	await cacheJLPTProgressData(cache, {
		userId: user.id,
		maxAccessibleLevel,
		maxSubjectLevel,
		subjectsFetchedAt: subjectsAreFresh ? matchingCache.subjectsFetchedAt : Date.now(),
		assignmentsFetchedAt: assignmentsAreFresh ? matchingCache.assignmentsFetchedAt : Date.now(),
		subjects,
		assignments
	});
	return {
		activitySubjects: subjects,
		activityAssignments: assignments,
		reviewStatistics,
		levelProgressions,
		currentLevel: user.level,
		maxAccessibleLevel,
		maxSubjectLevel,
		kanji: {
			subjects: subjects.filter((subject) => subject.object === 'kanji'),
			assignments: assignments.filter((assignment) => assignment.data.subject_type === 'kanji')
		},
		vocabulary: {
			subjects: subjects.filter((subject) => subject.object === 'vocabulary' || subject.object === 'kana_vocabulary'),
			assignments: assignments.filter(
				(assignment) => assignment.data.subject_type === 'vocabulary' || assignment.data.subject_type === 'kana_vocabulary'
			)
		}
	};
}

export async function getSubjectsByIds(
	apiToken: string,
	ids: number[],
	maxAccessibleLevel?: number
): Promise<WKSubject[]> {
	if (ids.length === 0) return [];
	const uniqueIds = [...new Set(ids)];
	const cache = await openSubjectCache();
	const subjectById = new Map<number, WKSubject>();
	const idsToFetch: number[] = [];
	if (cache) {
		await Promise.all(
			uniqueIds.map(async (id) => {
				try {
					const response = await cache.match(subjectCacheRequest(id));
					if (!response) {
						idsToFetch.push(id);
						return;
					}
					const cachedAt = Number(response.headers.get('X-WK-Flash-Cached-At'));
					if (!cachedAt || Date.now() - cachedAt >= SUBJECT_CACHE_TTL) {
						idsToFetch.push(id);
						return;
					}
					const subject = (await response.json()) as WKSubject;
					if (maxAccessibleLevel === undefined || subject.data.level <= maxAccessibleLevel) {
						subjectById.set(id, subject);
					}
				} catch {
					idsToFetch.push(id);
				}
			})
		);
	} else {
		idsToFetch.push(...uniqueIds);
	}

	// WaniKani limits URL length, so chunk large ID lists.
	const chunkSize = 500;
	for (let i = 0; i < idsToFetch.length; i += chunkSize) {
		const chunk = idsToFetch.slice(i, i + chunkSize);
		const levelFilter = maxAccessibleLevel === undefined
			? ''
			: `&levels=${accessibleLevels(maxAccessibleLevel)}`;
		const chunkSubjects = await wkFetchAllPages<WKSubject>(
			`/subjects?ids=${chunk.join(',')}${levelFilter}`,
			apiToken
		);
		for (const subject of chunkSubjects) {
			if (maxAccessibleLevel !== undefined && subject.data.level > maxAccessibleLevel) continue;
			subjectById.set(subject.id, subject);
			await cacheSubject(cache, subject);
		}
	}
	return uniqueIds.flatMap((id) => {
		const subject = subjectById.get(id);
		return subject ? [subject] : [];
	});
}

/** Loads an individual subject using WaniKani's human-readable subject slug. */
export async function getSubjectBySlug(
	apiToken: string,
	slug: string,
	types?: string
): Promise<WKSubject | null> {
	const typeFilter = types ? `&types=${encodeURIComponent(types)}` : '';
	const subjects = await wkFetchAllPages<WKSubject>(
		`/subjects?slugs=${encodeURIComponent(slug)}${typeFilter}`,
		apiToken
	);
	return subjects[0] ?? null;
}

/** Loads unlocked WaniKani subjects that have not been started yet. */
export async function getLessonQueue(apiToken: string): Promise<LessonCard[]> {
	const user = await getUser(apiToken);
	const maxAccessibleLevel = Math.min(user.level, user.subscription.max_level_granted);
	const assignments = await wkFetchAllPages<WKAssignment>(
		`/assignments?immediately_available_for_lessons=true&levels=${accessibleLevels(maxAccessibleLevel)}`,
		apiToken
	);
	const lessonAssignments = assignments.filter(
		(assignment) =>
			assignment.data.started_at == null &&
			assignment.data.hidden !== true &&
			(assignment.data.srs_stage ?? 0) === 0
	);
	const subjects = await getSubjectsByIds(
		apiToken,
		lessonAssignments.map((assignment) => assignment.data.subject_id),
		maxAccessibleLevel
	);
	const subjectById = new Map(subjects.map((subject) => [subject.id, subject]));

	return lessonAssignments
		.filter((assignment) => subjectById.has(assignment.data.subject_id))
		.sort((left, right) => {
			const leftSubject = subjectById.get(left.data.subject_id);
			const rightSubject = subjectById.get(right.data.subject_id);
			return (leftSubject?.data.level ?? 0) - (rightSubject?.data.level ?? 0) || left.id - right.id;
		})
		.map((assignment) => ({
			assignmentId: assignment.id,
			subject: subjectById.get(assignment.data.subject_id)!
		}));
}

async function getAccessibleAssignments(apiToken: string): Promise<{
	user: WKUser;
	assignments: WKAssignment[];
	reviewCount: number;
	upcoming: NextReviewBatch[];
	maxAccessibleLevel: number;
}> {
	const user = await getUser(apiToken);
	const maxAccessibleLevel = Math.min(user.level, user.subscription.max_level_granted);
	let currentSubjectIds: number[] = [];
	let upcoming: NextReviewBatch[] = [];
	try {
		const summary = await fetchReviewSummary(apiToken);
		currentSubjectIds = summary.currentSubjectIds;
		upcoming = summary.upcoming;
	} catch {
		upcoming = [];
	}
	const assignments = currentSubjectIds.length
		? await getAssignmentsBySubjectIds(apiToken, currentSubjectIds)
		: await getReviewAssignments(apiToken);
	// The review summary can briefly retain an item just submitted; the assignment's due time is authoritative.
	const now = Date.now();
	const reviewAssignments = assignments.filter((assignment) => {
		const availableAt = assignment.data.available_at ? Date.parse(assignment.data.available_at) : Number.NaN;
		return Number.isFinite(availableAt) && availableAt <= now;
	});
	return {
		user,
		assignments: reviewAssignments,
		reviewCount: reviewAssignments.length,
		upcoming,
		maxAccessibleLevel
	};
}

async function getAccessibleReviewData(apiToken: string): Promise<{
	user: WKUser;
	assignments: WKAssignment[];
	reviewCount: number;
	upcoming: NextReviewBatch[];
	subjectById: Map<number, WKSubject>;
	maxAccessibleLevel: number;
}> {
	const { user, assignments, reviewCount, upcoming, maxAccessibleLevel } = await getAccessibleAssignments(apiToken);
	const subjects = await getSubjectsByIds(
		apiToken,
		assignments.map((assignment) => assignment.data.subject_id)
	);
	const subjectById = new Map(subjects.map((subject) => [subject.id, subject]));
	return {
		user,
		reviewCount,
		upcoming,
		assignments: assignments.filter((assignment) => subjectById.has(assignment.data.subject_id)),
		subjectById,
		maxAccessibleLevel
	};
}

function reviewCardsFromData(
	assignments: WKAssignment[],
	subjectById: Map<number, WKSubject>,
	maxAccessibleLevel: number,
	currentUserLevel: number
): ReviewCard[] {
	return assignments.flatMap((assignment) => {
		const subject = subjectById.get(assignment.data.subject_id);
		if (!subject) return [];
		return [{
			assignmentId: assignment.id,
			availableAt: assignment.data.available_at,
			srsStage: assignment.data.srs_stage,
			maxAccessibleLevel,
			currentUserLevel,
			subject,
			needsReading: subject.object !== 'radical' && subject.object !== 'kana_vocabulary',
			incorrectCount: 0
		}];
	});
}

export interface LevelRadical {
	id: number;
	/** Written character, or null for image-only radicals. */
	character: string | null;
	slug: string;
	meaning: string;
	imageUrl: string | null;
	srsStage: number | null;
	availableAt: string | null;
	passedAt: string | null;
}

/** Radicals for the user's current level, with their SRS progress. Returns null if the lookup fails. */
async function getCurrentLevelRadicals(apiToken: string, level: number): Promise<LevelRadical[] | null> {
	try {
		const [subjects, levelAssignments] = await Promise.all([
			wkFetchAllPages<WKSubject>(`/subjects?types=radical&levels=${level}`, apiToken),
			wkFetchAllPages<WKAssignment>(`/assignments?subject_types=radical&levels=${level}`, apiToken)
		]);
		const assignmentsBySubjectId = new Map(
			levelAssignments.map((assignment) => [assignment.data.subject_id, assignment])
		);
		return subjects
			.filter((subject) => subject.object === 'radical')
			.sort((first, second) => first.id - second.id)
			.map((subject) => {
				const assignment = assignmentsBySubjectId.get(subject.id);
				return {
					id: subject.id,
					character: subject.data.characters,
					slug: subject.data.slug,
					meaning: primaryMeaning(subject),
					imageUrl: subjectImageUrl(subject),
					srsStage: assignment?.data.srs_stage ?? null,
					availableAt: assignment?.data.available_at ?? null,
					passedAt: assignment?.data.passed_at ?? null
				};
			});
	} catch {
		// The home page can still show review information if this optional summary fails.
		return null;
	}
}

async function fetchReviewOverview(apiToken: string): Promise<{
	user: WKUser;
	reviewCount: number;
	cards: ReviewCard[];
	nextReviewBatch: NextReviewBatch | null | undefined;
	upcomingReviewBatches: NextReviewBatch[] | undefined;
	weakestItems: WeakestItem[] | null;
	dailyReviewActivity: DailyReviewActivity | null;
	currentLevelKanji: {
		id: number;
		character: string;
		srsStage: number | null;
		availableAt: string | null;
		passedAt: string | null;
		unlocked: boolean;
	}[] | null;
	currentLevelRadicals: LevelRadical[] | null;
}> {
	const [reviewData, weakestItems, dailyReviewActivity] = await Promise.all([
		getAccessibleReviewData(apiToken),
		getWeakestItems(apiToken),
		getTodayReviewActivity(apiToken)
	]);
	const { user, assignments, reviewCount, upcoming: upcomingReviewBatches, subjectById, maxAccessibleLevel } = reviewData;
	let currentLevelKanji: {
		id: number;
		character: string;
		srsStage: number | null;
		availableAt: string | null;
		passedAt: string | null;
		unlocked: boolean;
	}[] | null = null;
	try {
		const [subjects, levelAssignments] = await Promise.all([
			wkFetchAllPages<WKSubject>(`/subjects?types=kanji&levels=${user.level}`, apiToken),
			wkFetchAllPages<WKAssignment>(`/assignments?subject_types=kanji&levels=${user.level}`, apiToken)
		]);
		const assignmentsBySubjectId = new Map(
			levelAssignments.map((assignment) => [assignment.data.subject_id, assignment])
		);
		currentLevelKanji = subjects
			.filter((subject) => subject.object === 'kanji' && subject.data.characters)
			.sort((first, second) => first.id - second.id)
			.map((subject) => ({
				id: subject.id,
				character: subject.data.characters!,
				srsStage: assignmentsBySubjectId.get(subject.id)?.data.srs_stage ?? null,
				availableAt: assignmentsBySubjectId.get(subject.id)?.data.available_at ?? null,
				passedAt: assignmentsBySubjectId.get(subject.id)?.data.passed_at ?? null,
				// Locked kanji have no unlock yet, so no unlocked_at (or started_at) on their assignment.
				unlocked: Boolean(
					assignmentsBySubjectId.get(subject.id)?.data.unlocked_at ??
						assignmentsBySubjectId.get(subject.id)?.data.started_at
				)
			}));
	} catch {
		// The home page can still show review information if this optional summary fails.
	}
	const currentLevelRadicals = await getCurrentLevelRadicals(apiToken, user.level);
	const nextReviewBatch = upcomingReviewBatches[0] ?? null;
	const cachedUpcomingReviewBatches = upcomingReviewBatches;
	const cards = reviewCardsFromData(assignments, subjectById, maxAccessibleLevel, user.level);
	await cacheReviewQueue(
		cards,
		user,
		reviewCount,
		nextReviewBatch,
		weakestItems,
		cachedUpcomingReviewBatches,
		dailyReviewActivity
	);
	return {
		user,
		reviewCount,
		cards,
		nextReviewBatch,
		upcomingReviewBatches: cachedUpcomingReviewBatches,
		weakestItems,
		dailyReviewActivity,
		currentLevelKanji,
		currentLevelRadicals
	};
}

type ReviewOverview = Awaited<ReturnType<typeof fetchReviewOverview>>;
type TimedCacheEntry<T> = { fetchedAt: number; value: T };

const reviewOverviewCache = new Map<string, TimedCacheEntry<ReviewOverview>>();
const reviewOverviewRequests = new Map<string, Promise<ReviewOverview>>();
const jlptProgressDataCache = new Map<
	string,
	TimedCacheEntry<Awaited<ReturnType<typeof fetchJLPTProgressData>>>
>();
const jlptProgressDataRequests = new Map<string, Promise<Awaited<ReturnType<typeof fetchJLPTProgressData>>>>();

function clearMemoryPageDataCaches(): void {
	pageDataCacheEpoch++;
	reviewOverviewCache.clear();
	reviewOverviewRequests.clear();
	jlptProgressDataCache.clear();
	jlptProgressDataRequests.clear();
}

function isReviewOverview(value: unknown): value is ReviewOverview {
	if (typeof value !== 'object' || value === null) return false;
	const data = value as Record<string, unknown>;
	const user = data.user;
	return (
		typeof data.reviewCount === 'number' &&
		Array.isArray(data.cards) &&
		typeof user === 'object' &&
		user !== null &&
		typeof (user as Record<string, unknown>).username === 'string' &&
		(data.currentLevelKanji === null || Array.isArray(data.currentLevelKanji)) &&
		(data.currentLevelRadicals === null || Array.isArray(data.currentLevelRadicals))
	);
}

export async function getReviewOverview(
	apiToken: string,
	options: { forceRefresh?: boolean } = {}
): Promise<ReviewOverview> {
	const cached = reviewOverviewCache.get(apiToken);
	if (!options.forceRefresh && cached && Date.now() - cached.fetchedAt < PAGE_DATA_CACHE_TTL) {
		return cached.value;
	}
	const pending = reviewOverviewRequests.get(apiToken);
	if (pending) return pending;

	const requestEpoch = pageDataCacheEpoch;
	const request = (async () => {
		if (!options.forceRefresh) {
			const persisted = await getCachedPageData(apiToken, 'dashboard', isReviewOverview);
			if (persisted) {
				if (requestEpoch === pageDataCacheEpoch) reviewOverviewCache.set(apiToken, persisted);
				return persisted.value;
			}
		}
		const value = await fetchReviewOverview(apiToken);
		if (requestEpoch === pageDataCacheEpoch) {
			const fetchedAt = Date.now();
			reviewOverviewCache.set(apiToken, { fetchedAt, value });
			void cachePageData(apiToken, 'dashboard', value, fetchedAt);
		}
		return value;
	})()
		.finally(() => {
			if (reviewOverviewRequests.get(apiToken) === request) {
				reviewOverviewRequests.delete(apiToken);
			}
		});
	reviewOverviewRequests.set(apiToken, request);
	return request;
}

/**
 * Lowest lifetime-accuracy items from WaniKani review statistics.
 * Uses percentages_less_than so the API only returns struggling subjects.
 */
export async function getWeakestItems(
	apiToken: string,
	maxAccessibleLevel?: number
): Promise<WeakestItem[] | null> {
	try {
		const statistics = await wkFetchAllPages<WKReviewStatistic>(
			`/review_statistics?percentages_less_than=${WEAKEST_PERCENTAGE_LESS_THAN}`,
			apiToken
		);
		const ranked = rankWeakestStatistics(statistics);
		const subjects = await getSubjectsByIds(
			apiToken,
			ranked.map((statistic) => statistic.data.subject_id),
			maxAccessibleLevel
		);
		return weakestItemsFromStatistics(statistics, subjects);
	} catch {
		return null;
	}
}

/** Counts today’s completed reviews using the same review-history fallback as Analytics. */
export async function getTodayReviewActivity(apiToken: string): Promise<DailyReviewActivity | null> {
	const updatedAfter = new Date();
	updatedAfter.setHours(0, 0, 0, 0);
	const filter = encodeURIComponent(updatedAfter.toISOString());
	try {
		const [assignments, reviewStatistics] = await Promise.all([
			wkFetchAllPages<WKAssignment>(`/assignments?updated_after=${filter}`, apiToken).catch(() => []),
			wkFetchAllPages<WKReviewStatistic>(`/review_statistics?updated_after=${filter}`, apiToken).catch(() => null)
		]);
		return calculateDailyReviewActivity(assignments, reviewStatistics);
	} catch {
		return null;
	}
}

/** Builds the combined meaning+reading review queue for every currently available review. */
export async function buildReviewQueue(apiToken: string): Promise<ReviewCard[]> {
	const { user, assignments, reviewCount, subjectById, maxAccessibleLevel } = await getAccessibleReviewData(apiToken);
	const cards = reviewCardsFromData(assignments, subjectById, maxAccessibleLevel, user.level);
	await cacheReviewQueue(cards, user, reviewCount);
	return cards;
}

/** Submits the final result for an assignment once its combined card has been graded correct. */
export async function submitReview(
	apiToken: string,
	assignmentId: number,
	incorrectCount: number,
	needsReading: boolean
): Promise<ReviewStageResult> {
	const res = await wkFetchResponse(`${BASE_URL}/reviews`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${apiToken}`,
			'Wanikani-Revision': '20170710',
			'Content-Type': 'application/json'
		},
		body: JSON.stringify({
			review: {
				assignment_id: assignmentId,
				incorrect_meaning_answers: incorrectCount,
				// WaniKani rejects a non-zero reading count for subjects that have no reading.
				incorrect_reading_answers: needsReading ? incorrectCount : 0
			}
		})
	});
	if (!res.ok) {
		if (res.status === 401) throw new WaniKaniError('Invalid API key.', 401);
		if (res.status === 429) throw new WaniKaniError('WaniKani rate limit reached. Please try again shortly.', 429);
		const body = await res.text();
		throw new WaniKaniError(`Failed to submit review (${res.status}): ${body}`, res.status);
	}
	const response = (await res.json().catch(() => null)) as {
		data?: { starting_srs_stage?: number; ending_srs_stage?: number };
		resources_updated?: { assignment?: { data?: { srs_stage?: number } } };
	} | null;
	await invalidateCachedJLPTAssignments();
	return {
		startingSrsStage: response?.data?.starting_srs_stage ?? null,
		endingSrsStage:
			response?.resources_updated?.assignment?.data?.srs_stage ?? response?.data?.ending_srs_stage ?? null
	};
}

/** Marks a lesson complete and moves the assignment into WaniKani reviews. */
export async function startAssignment(apiToken: string, assignmentId: number): Promise<void> {
	const res = await wkFetchResponse(`${BASE_URL}/assignments/${assignmentId}/start`, {
		method: 'PUT',
		headers: {
			Authorization: `Bearer ${apiToken}`,
			'Wanikani-Revision': '20170710',
			'Content-Type': 'application/json; charset=utf-8'
		},
		body: JSON.stringify({ assignment: {} })
	});
	if (res.ok) {
		await invalidateCachedJLPTAssignments();
		return;
	}
	if (res.status === 401) throw new WaniKaniError('Invalid API key.', 401);
	if (res.status === 429) throw new WaniKaniError('WaniKani rate limit reached. Please try again shortly.', 429);
	if (res.status === 422) {
		try {
			const assignment = await getAssignment(apiToken, assignmentId);
			if (assignment.data.started_at) {
				await invalidateCachedJLPTAssignments();
				return;
			}
		} catch {
			// Fall through to the original start error.
		}
	}
	const body = await res.text();
	throw new WaniKaniError(`Failed to start lesson (${res.status}): ${body}`, res.status);
}
