/**
 * A 5-field cron expression, evaluated in a time zone. PURE.
 *
 * Step 7 of the resource plan moves the scheduled jobs' clock out of
 * cron-worker (Temporal Schedules) into fleet-manager. This is that clock's
 * arithmetic and nothing else: which minutes an expression fires in.
 *
 * Fields: minute hour day-of-month month day-of-week. Each is `*`, a number, a
 * range `a-b`, a step `*\/n` or `a-b/n`, or a comma list of those. Months and
 * days take their three-letter names (JAN..DEC, SUN..SAT, case-insensitive);
 * day-of-week 7 is Sunday too. When both day fields are restricted, a minute
 * matches when EITHER does (the Vixie rule every cron and Temporal follow).
 *
 * The zone is an IANA name. A minute fires when its wall-clock time in that
 * zone matches, so a fire follows the zone across a daylight-saving change:
 * 22:30 in America/Los_Angeles is 06:30Z in winter and 05:30Z in summer. A
 * wall-clock minute that does not exist on a spring-forward night never fires;
 * one that happens twice on a fall-back night fires twice. Neither touches
 * any schedule declared on 2026-12-05 (the zoned ones are 22:30, 23:00, 08:00).
 */

export interface CronSpec {
	expr: string;
	minute: ReadonlySet<number>;
	hour: ReadonlySet<number>;
	dom: ReadonlySet<number>;
	month: ReadonlySet<number>;
	dow: ReadonlySet<number>;
	/** The day field was `*`: only the other day field restricts. */
	domAny: boolean;
	dowAny: boolean;
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

function value(raw: string, names: string[] | null, offset: number, expr: string): number {
	const named = names?.indexOf(raw.toUpperCase()) ?? -1;
	if (named >= 0) return named + offset;
	if (!/^\d+$/.test(raw))
		throw new Error(`cron ${JSON.stringify(expr)}: ${JSON.stringify(raw)} is not a number`);
	return Number(raw);
}

function field(
	raw: string,
	lo: number,
	hi: number,
	names: string[] | null,
	offset: number,
	expr: string
): { set: Set<number>; any: boolean } {
	const set = new Set<number>();
	for (const part of raw.split(',')) {
		const [range, stepRaw, extra] = part.split('/');
		if (extra !== undefined || range === '')
			throw new Error(`cron ${JSON.stringify(expr)}: bad field ${JSON.stringify(raw)}`);
		const step = stepRaw === undefined ? 1 : Number(stepRaw);
		if (!Number.isInteger(step) || step < 1)
			throw new Error(`cron ${JSON.stringify(expr)}: bad step in ${JSON.stringify(part)}`);
		let a: number;
		let b: number;
		if (range === '*') {
			a = lo;
			b = hi;
		} else if (range.includes('-')) {
			const [x, y, more] = range.split('-');
			if (more !== undefined)
				throw new Error(`cron ${JSON.stringify(expr)}: bad range ${JSON.stringify(range)}`);
			a = value(x, names, offset, expr);
			b = value(y, names, offset, expr);
		} else {
			a = value(range, names, offset, expr);
			b = stepRaw === undefined ? a : hi;
		}
		if (a < lo || b > hi || a > b)
			throw new Error(
				`cron ${JSON.stringify(expr)}: ${JSON.stringify(part)} is outside ${lo}-${hi}`
			);
		for (let v = a; v <= b; v += step) set.add(v);
	}
	return { set, any: raw === '*' };
}

/** Parse a 5-field expression. Throws on anything it does not understand. */
export function parseCron(expr: string): CronSpec {
	const parts = expr.trim().split(/\s+/);
	if (parts.length !== 5)
		throw new Error(`cron ${JSON.stringify(expr)}: needs 5 fields, has ${parts.length}`);
	const [mi, h, dm, mo, dw] = parts;
	const dow = field(dw, 0, 7, DAYS, 0, expr);
	if (dow.set.has(7)) {
		dow.set.delete(7);
		dow.set.add(0);
	}
	const dom = field(dm, 1, 31, null, 0, expr);
	return {
		expr,
		minute: field(mi, 0, 59, null, 0, expr).set,
		hour: field(h, 0, 23, null, 0, expr).set,
		dom: dom.set,
		month: field(mo, 1, 12, MONTHS, 1, expr).set,
		dow: dow.set,
		domAny: dom.any,
		dowAny: dow.any,
	};
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
	let f = formatters.get(tz);
	if (!f) {
		// Throws RangeError on a zone the runtime does not know: never guessed.
		f = new Intl.DateTimeFormat('en-US', {
			timeZone: tz,
			hourCycle: 'h23',
			year: 'numeric',
			month: 'numeric',
			day: 'numeric',
			hour: 'numeric',
			minute: 'numeric',
			weekday: 'short',
		});
		formatters.set(tz, f);
	}
	return f;
}

/** The wall-clock fields of `ms` in `tz`. */
export function wallClock(
	ms: number,
	tz: string
): { minute: number; hour: number; dom: number; month: number; dow: number } {
	const parts: Record<string, string> = {};
	for (const p of formatter(tz).formatToParts(new Date(ms))) parts[p.type] = p.value;
	return {
		minute: Number(parts.minute),
		hour: Number(parts.hour),
		dom: Number(parts.day),
		month: Number(parts.month),
		dow: DAYS.indexOf(parts.weekday.slice(0, 3).toUpperCase()),
	};
}

/** Does the minute starting at `ms` fire? */
export function cronMatches(spec: CronSpec, ms: number, tz: string): boolean {
	const w = wallClock(ms, tz);
	if (!spec.minute.has(w.minute) || !spec.hour.has(w.hour) || !spec.month.has(w.month))
		return false;
	const domOk = spec.dom.has(w.dom);
	const dowOk = spec.dow.has(w.dow);
	if (spec.domAny && spec.dowAny) return true;
	if (spec.domAny) return dowOk;
	if (spec.dowAny) return domOk;
	return domOk || dowOk;
}

const MINUTE = 60_000;

/**
 * Every minute in (`afterMs`, `uptoMs`] at which `spec` fires in `tz`, as the
 * epoch ms of the minute's start, oldest first. A zone's offset is whole
 * minutes, so stepping UTC minutes visits every wall-clock minute.
 */
export function firesBetween(
	spec: CronSpec,
	tz: string,
	afterMs: number,
	uptoMs: number
): number[] {
	const out: number[] = [];
	for (let m = Math.floor(afterMs / MINUTE) * MINUTE + MINUTE; m <= uptoMs; m += MINUTE) {
		if (cronMatches(spec, m, tz)) out.push(m);
	}
	return out;
}
