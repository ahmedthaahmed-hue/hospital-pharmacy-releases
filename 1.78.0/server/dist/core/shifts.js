// The hospital's shifts (setting desk.shifts, release 1.78): the times the pharmacists change over.
/** "08:00, 14:00" → the shifts' start times in order; null: not a list of one to six times. */
export function shiftTimes(text) {
    const parts = text.split(/[,،;\s]+/).filter(Boolean);
    if (!parts.length || parts.length > 6 || parts.some((p) => !/^([01]?\d|2[0-3]):[0-5]\d$/.test(p)))
        return null;
    return [...new Set(parts.map((p) => p.padStart(5, "0")))].sort();
}
