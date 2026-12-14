import type { WKAssignment, WKReviewStatistic, WKSubject } from './types';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const NORMAL_INTERVAL_HOURS = [0, 4, 8, 23, 47, 167, 335, 719, 2879];
const ACCELERATED_INTERVAL_HOURS = [0, 2, 4, 8, 23, 167, 335, 719, 2879];

export type ForecastDay = {
	/** Local calendar day key, e.g. 2026-12-13 */
	dayKey: string;
	/** Midnight local time for this day */
	start: Date;
	/** Reviews from items already in the SRS queue */
	existing: number;
	/** Reviews caused by the assumed new-lesson pace */
	fromNewLessons: number;
	total: number;
};

export type DailyReviewForecast = {
	days: ForecastDay[];
	horizonDays: number;
	newLessonsPerDay: number;
	averageDailyReviews: number;
	averageExistingDailyReviews: number;
	peakDailyReviews: number;
	totalReviews: number;
	totalFromNewLessons: number;
	accuracyPercent: number;
	projectedAccuracyPercent: number;
	accuracySource: 'measured' | 'fallback';
};

export type DailyReviewForecastOptions = {
	assignments: WKAssignment[];
	subjects: WKSubject[];
	currentLevel: number;
	newLessonsPerDay: number;
	reviewStatistics?: WKReviewStatistic[] | null;
	/** Exact queue size due now, when known. */
	currentReviewCount?: number;
	/** Scheduled reviews that become due later today. */
	todayUpcomingReviewCount?: number;
	horizonDays?: number;
	now?: Date;
};

export function calculateReviewAccuracy(reviewStatistics: WKReviewStatistic[] | null): number | null {
	let correct = 0;
	let answers = 0;
	for (const statistic of reviewStatistics ?? []) {
		if (statistic.data.hidden) continue;
		const meaningCorrect = statistic.data.meaning_correct ?? 0;
		const readingCorrect = statistic.data.reading_correct ?? 0;
		correct += meaningCorrect + readingCorrect;
		answers += meaningCorrect + (statistic.data.meaning_incorrect ?? 0) +
			readingCorrect + (statistic.data.reading_incorrect ?? 0);
	}
	return answers > 0 ? Math.round((correct / answers) * 1000) / 10 : null;
}

function projectedAccuracy(currentAccuracy: number, dayIndex: number): number {
	const targetAccuracy = 95;
	// Exponential improvement gives a fast initial gain and a bounded long-term target.
	const improvementTimeDays = 90;
	if (currentAccuracy >= targetAccuracy) return currentAccuracy;
	return currentAccuracy + (targetAccuracy - currentAccuracy) *
		(1 - Math.exp(-dayIndex / improvementTimeDays));
}

function intervalHours(stage: number, level: number): number | null {
	const intervals = level <= 2 ? ACCELERATED_INTERVAL_HOURS : NORMAL_INTERVAL_HOURS;
	return intervals[stage] ?? null;
}

function startOfLocalDay(date: Date): Date {
	const start = new Date(date);
	start.setHours(0, 0, 0, 0);
	return start;
}

function localDayKey(date: Date): string {
	const year = date.getFullYear();
	const month = String(date.getMonth() + 1).padStart(2, '0');
	const day = String(date.getDate()).padStart(2, '0');
	return `${year}-${month}-${day}`;
}

function timestamp(value: string | null | undefined): number | null {
	if (!value) return null;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : null;
}

function dayIndex(dueAt: number, rangeStart: number, horizonDays: number): number | null {
	const index = Math.floor((dueAt - rangeStart) / DAY_MS);
	if (index < 0 || index >= horizonDays) return null;
	return index;
}

/** Project every successful review for an item until burn or the horizon ends. */
function projectReviews(
	counts: number[],
	stage: number,
	firstDueAt: number,
	level: number,
	rangeStart: number,
	horizonDays: number
) {
	let currentStage = stage;
	let dueAt = firstDueAt;
	const horizonEnd = rangeStart + horizonDays * DAY_MS;

	while (currentStage >= 1 && currentStage < 9 && dueAt < horizonEnd) {
		const index = dayIndex(Math.max(dueAt, rangeStart), rangeStart, horizonDays);
		if (index !== null) counts[index] += 1;
		currentStage += 1;
		if (currentStage >= 9) break;
		const interval = intervalHours(currentStage, level);
		if (interval === null) break;
		dueAt += interval * HOUR_MS;
	}
}

/**
 * Estimates how many reviews land each local day over the next horizon,
 * including optional new lessons started at a steady daily pace.
 */
export function calculateDailyReviewForecast({
	assignments,
	subjects,
	currentLevel,
	newLessonsPerDay,
	reviewStatistics,
	currentReviewCount,
	todayUpcomingReviewCount,
	horizonDays = 14,
	now = new Date()
}: DailyReviewForecastOptions): DailyReviewForecast {
	const safeHorizon = Number.isFinite(horizonDays) ? Math.max(1, Math.min(365, Math.round(horizonDays))) : 14;
	const safeNewLessons = Number.isFinite(newLessonsPerDay)
		? Math.max(0, Math.min(100, Math.round(newLessonsPerDay)))
		: 0;
	const measuredAccuracy = calculateReviewAccuracy(reviewStatistics ?? null);
	const accuracyPercent = measuredAccuracy ?? 90;
	const accuracySource = measuredAccuracy === null ? 'fallback' : 'measured';
	const exactCurrentReviewCount = currentReviewCount !== undefined &&
		Number.isInteger(currentReviewCount) && currentReviewCount >= 0
		? currentReviewCount
		: null;
	const exactTodayUpcomingReviewCount = todayUpcomingReviewCount !== undefined &&
		Number.isInteger(todayUpcomingReviewCount) && todayUpcomingReviewCount >= 0
		? todayUpcomingReviewCount
		: null;
	const rangeStart = startOfLocalDay(now).getTime();
	const subjectsById = new Map(subjects.map((subject) => [subject.id, subject]));
	const existingCounts = Array.from({ length: safeHorizon }, () => 0);
	const newLessonCounts = Array.from({ length: safeHorizon }, () => 0);

	for (const assignment of assignments) {
		const { data } = assignment;
		if (data.hidden || data.srs_stage < 1 || data.srs_stage >= 9) continue;
		const subject = subjectsById.get(data.subject_id);
		if (!subject || subject.data.hidden_at) continue;
		const availableAt = timestamp(data.available_at);
		if (availableAt === null) continue;
		const dueAt = Math.max(now.getTime(), availableAt);
		projectReviews(existingCounts, data.srs_stage, dueAt, subject.data.level, rangeStart, safeHorizon);
	}

	if (safeNewLessons > 0) {
		const apprenticeInterval = intervalHours(1, currentLevel) ?? 4;
		for (let day = 0; day < safeHorizon; day++) {
			const lessonAt = day === 0
				? now.getTime()
				: rangeStart + day * DAY_MS + 9 * HOUR_MS;
			const firstDueAt = lessonAt + apprenticeInterval * HOUR_MS;
			for (let item = 0; item < safeNewLessons; item++) {
				projectReviews(newLessonCounts, 1, firstDueAt, currentLevel, rangeStart, safeHorizon);
			}
		}
	}

	const days: ForecastDay[] = existingCounts.map((existing, index) => {
		const start = new Date(rangeStart + index * DAY_MS);
		const accuracy = Math.max(0.01, projectedAccuracy(accuracyPercent, index) / 100);
		const existingAttempts = index === 0 && exactCurrentReviewCount !== null &&
			exactTodayUpcomingReviewCount !== null
			? exactCurrentReviewCount + exactTodayUpcomingReviewCount
			: existing > 0
				? existing / accuracy
				: 0;
		const fromNewLessons = index > 0 && newLessonCounts[index] > 0
			? newLessonCounts[index] / accuracy
			: 0;
		return {
			dayKey: localDayKey(start),
			start,
			existing: Math.round(existingAttempts * 10) / 10,
			fromNewLessons: Math.round(fromNewLessons * 10) / 10,
			total: Math.round((existingAttempts + fromNewLessons) * 10) / 10
		};
	});

	const totalReviews = days.reduce((sum, day) => sum + day.total, 0);
	const totalExisting = days.reduce((sum, day) => sum + day.existing, 0);
	const totalFromNewLessons = days.reduce((sum, day) => sum + day.fromNewLessons, 0);
	const peakDailyReviews = days.reduce((peak, day) => Math.max(peak, day.total), 0);
	const roundAverage = (total: number) => Math.round((total / safeHorizon) * 10) / 10;

	return {
		days,
		horizonDays: safeHorizon,
		newLessonsPerDay: safeNewLessons,
		averageDailyReviews: roundAverage(totalReviews),
		averageExistingDailyReviews: roundAverage(totalExisting),
		peakDailyReviews,
		totalReviews,
		totalFromNewLessons,
		accuracyPercent,
		projectedAccuracyPercent: Math.round(projectedAccuracy(accuracyPercent, safeHorizon - 1) * 10) / 10,
		accuracySource
	};
}
