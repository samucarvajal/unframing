// Dates and times in Sydney, where the canvas's day begins and ends

const TIME_ZONE = 'Australia/Sydney';

function formatSydneyTime(date = new Date()) {
    return date.toLocaleString('en-AU', { timeZone: TIME_ZONE, hour12: false });
}

/** Sydney's UTC offset in minutes at a given instant (handles daylight saving). */
function sydneyOffsetMinutes(date) {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, timeZoneName: 'longOffset' })
        .formatToParts(date)
        .find((p) => p.type === 'timeZoneName').value; // e.g. "GMT+10:00" or "GMT+11:00"
    const m = parts.match(/GMT([+-])(\d{2}):(\d{2})/);
    if (!m) return 600; // AEST fallback; should never happen
    return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}

/** The calendar date (year, month, day) it is in Sydney at a given instant. */
function sydneyDateParts(date) {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, year: 'numeric', month: 'numeric', day: 'numeric' })
        .formatToParts(date);
    const get = (type) => Number(parts.find((p) => p.type === type).value);
    return { year: get('year'), month: get('month'), day: get('day') };
}

/** The Sydney calendar date as "YYYY-MM-DD", e.g. "2026-12-16". */
function sydneyDay(date = new Date()) {
    const { year, month, day } = sydneyDateParts(date);
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * The instant of the next midnight in Sydney. Takes the Sydney calendar
 * date, moves to the following day at 00:00 local, and converts to UTC
 * using the offset in force at that moment, so the day is 23, 24 or 25
 * hours long as daylight saving requires.
 */
function getNextSydneyMidnight(now = new Date()) {
    const { year, month, day } = sydneyDateParts(now);
    const localMidnightAsUtc = Date.UTC(year, month - 1, day + 1, 0, 0, 0, 0);
    // First guess with the current offset, then correct with the offset at the guess
    let candidate = new Date(localMidnightAsUtc - sydneyOffsetMinutes(now) * 60_000);
    candidate = new Date(localMidnightAsUtc - sydneyOffsetMinutes(candidate) * 60_000);
    return candidate;
}

/**
 * The last minute of a Sydney day ("YYYY-MM-DD"), as an instant. Used as a
 * canvas's date in the museum, so a canvas drawn on the 31st stays in that
 * month even though it's posted just after midnight.
 */
function endOfSydneyDay(day) {
    const [year, month, date] = day.split('-').map(Number);
    const noonUtc = new Date(Date.UTC(year, month - 1, date, 2)); // safely inside that Sydney day
    return new Date(getNextSydneyMidnight(noonUtc).getTime() - 60_000);
}

module.exports = { TIME_ZONE, formatSydneyTime, sydneyDay, getNextSydneyMidnight, endOfSydneyDay };
