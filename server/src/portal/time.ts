/**
 * Deadlines, in Abu Dhabi time.
 *
 * Every deadline is stored as the last minute that still counts, the way people
 * say it: "Thursday 11:59 PM" includes 11:59:30. All comparisons go through
 * `isPast`, so that rule exists in one place.
 */
const TIME_ZONE = 'Asia/Dubai';
/** The UAE has no daylight saving time, so the offset is fixed. */
const UTC_OFFSET = '+04:00';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export function isPast(moment: Date, deadline: Date): boolean {
    return moment.getTime() >= deadline.getTime() + MINUTE;
}

/** Reads "2027-01-28 23:59" (or with a T) as Abu Dhabi time. Null if it is not a real time. */
export function parseLocal(text: string): Date | null {
    const m = text.trim().match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})$/);
    if (!m) return null;
    const date = new Date(`${m[1]}T${m[2]}:00${UTC_OFFSET}`);
    // Feb 30 silently becomes Mar 2, so check that it reads back the same.
    if (Number.isNaN(date.getTime()) || toLocalInput(date) !== `${m[1]}T${m[2]}`) return null;
    return date;
}

/** "2027-01-28T23:59" in Abu Dhabi, the format of a datetime-local field. */
export function toLocalInput(date: Date): string {
    return new Date(date.getTime() + 4 * 60 * MINUTE).toISOString().slice(0, 16);
}

/** 11:59 PM on the first Sunday on or after the deadline's date: when homework closes. */
export function sundayNight(due: Date): Date {
    const day = toLocalInput(due).slice(0, 10);
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
    const midnight = new Date(`${day}T00:00:00${UTC_OFFSET}`);
    return new Date(midnight.getTime() + ((7 - weekday) % 7) * DAY + DAY - MINUTE);
}

/** Midnight in Abu Dhabi at the start of this moment's day. */
export function startOfDay(moment: Date): Date {
    return new Date(`${toLocalInput(moment).slice(0, 10)}T00:00:00${UTC_OFFSET}`);
}

export const nextMidnight = (moment: Date): Date => new Date(startOfDay(moment).getTime() + DAY);

/** The Monday whose feedback summary is due: a week starts on Monday, 7:00 AM. As "2027-01-25". */
export function summaryMonday(moment: Date): string {
    const day = new Date(moment.getTime() + (4 - 7) * 60 * MINUTE);
    return new Date(day.getTime() - ((day.getUTCDay() + 6) % 7) * DAY).toISOString().slice(0, 10);
}

/** 7:00 AM in Abu Dhabi on that Monday. */
export const summaryTime = (monday: string): Date => new Date(`${monday}T07:00:00${UTC_OFFSET}`);

const FORMAT = new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
});

/** "Thu, Jan 28, 11:59 PM" */
export function formatTime(date: Date): string {
    // Newer ICU versions put a narrow no-break space before AM/PM.
    return FORMAT.format(date).replace(/\u202f/g, ' ');
}

const SECONDS = new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE,
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
});

/** With year and seconds, for receipts. */
export function formatExact(date: Date): string {
    return SECONDS.format(date).replace(/\u202f/g, ' ');
}
