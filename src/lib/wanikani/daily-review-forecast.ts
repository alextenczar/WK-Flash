import type { WKAssignment, WKSubject } from './types';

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
};

export type DailyReviewForecastOptions = {
	assignments: WKAssignment[];
	subjects: WKSubject[];
	currentLevel: number;
	newLessonsPerDay: number;
	horizonDays?: number;
	now?: Date;
};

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
	horizonDays = 14,
	now = new Date()
}: DailyReviewForecastOptions): DailyReviewForecast {
	const safeHorizon = Number.isFinite(horizonDays) ? Math.max(1, Math.min(60, Math.round(horizonDays))) : 14;
	const safeNewLessons = Number.isFinite(newLessonsPerDay)
		? Math.max(0, Math.min(100, Math.round(newLessonsPerDay)))
		: 0;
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
		const fromNewLessons = newLessonCounts[index];
		return {
			dayKey: localDayKey(start),
			start,
			existing,
			fromNewLessons,
			total: existing + fromNewLessons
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
		totalFromNewLessons
	};
}
