/**
 * doctor-findings-watchdog — judges one node's `$health.watchdog` facet:
 * whether the daemon is running, what wakes it, and whether it watches the
 * right sensor.
 *
 * Moved out of `doctor-findings.mjs` (wave shrink-1 lane D), body unchanged.
 * `t` is read straight off `health.thermal`, the same snapshot
 * `doctor-findings-thermal.mjs` reads — not a value computed by that module
 * and handed in, so reading it again here costs nothing and keeps this a
 * pure move rather than a restructure.
 */

import { ADVISORY, BLOCKING } from './preflight.mjs';
import { f } from './doctor-findings-record.mjs';
import { SENSOR_DISAGREE_C } from './doctor-findings-thresholds.mjs';

/** Above this, max-temperature is a limit no CPU reaches (they shut themselves off near 100-105 °C). */
const MAX_TEMP_C_CEILING = 125;

/**
 * @param {ReturnType<import('./doctor-facet.mjs').healthFacet>} health
 * @returns {object[]}
 */
export function watchdogFindings(health) {
	const out = [];
	const t = health.thermal ?? {};
	const w = health.watchdog ?? {};
	// `enabled: not-found` MEANS THE UNIT DOES NOT EXIST, which is a different
	// fact from a unit that exists and is stopped. hokon has no `watchdog`
	// package at all — it is a claw safety control, configured by the node
	// profile — so judging it by the claws' rule reported the production host as
	// BLOCKING for not running software nobody ever installed there. The fact is
	// still recorded in `$health.watchdog`; it is just not a finding.
	const watchdogInstalled = w.enabled !== null && w.enabled !== 'not-found';
	if (watchdogInstalled && w.active && w.active !== 'active') {
		out.push(
			f(
				health,
				'watchdog',
				BLOCKING,
				'not-running',
				`the watchdog daemon is "${w.active}" (enabled: ${w.enabled}), wd_keepalive is ` +
					`"${w.keepalive}". Recover with: systemctl stop wd_keepalive && systemctl start watchdog`
			)
		);
	}
	// A LOAD TRIGGER REBOOTS A BUSY NODE, NOT A WEDGED ONE. The profile writes
	// none; a line here is a hand edit or a node bootstrapped before 2026-10-30.
	// Even `max-load-1` alone is a 15-minute ceiling of half its value, because
	// the daemon derives max-load-5/15 when they are unset: that is how claw-8
	// was rebooted at 52/48/34 with two heavy jobs beside its hosting slice.
	if (watchdogInstalled && w.loadTrigger && w.loadTrigger !== 'none') {
		out.push(
			f(
				health,
				'watchdog',
				ADVISORY,
				'load-trigger',
				`watchdog.conf reboots this node on load (${w.loadTrigger}). Load is not a wedge ` +
					'signal on a CI node, and an unset max-load-15 is half of max-load-1. Remove ' +
					'every max-load-* line from /etc/watchdog.conf and restart watchdog.',
				{ loadTrigger: w.loadTrigger }
			)
		);
	}
	// A LIMIT NO CPU REACHES. The daemon reads max-temperature in whole degrees;
	// every node carried 95000 (millidegrees) until 2026-12-29, so none had a
	// temperature check. ADVISORY while it is new, and because claw-1 is left on
	// it by the operator until its cooling is looked at.
	if (watchdogInstalled && w.sensorPath && w.maxTemp > MAX_TEMP_C_CEILING) {
		out.push(
			f(
				health,
				'watchdog',
				ADVISORY,
				'limit-unreachable',
				`watchdog.conf's max-temperature is ${w.maxTemp}, read as ${w.maxTemp} °C: the ` +
					'temperature check can never fire. The value is whole degrees (95, not 95000).',
				{ maxTemp: w.maxTemp }
			)
		);
	}
	// WRONG SENSOR IS JUDGED INSIDE ONE SNAPSHOT (fleet-manager#297). The thermal
	// probe reads every sensor at idle and again under load, so the watched zone
	// and the die are compared at the same instant, twice. `w.sensorC` is read at
	// doctor time, a different moment: on 2026-12-14 claw-4 was running CI then
	// and its correct package sensor read 69 °C against a 29 °C IDLE die, which
	// read as BLOCKING. And idle alone cannot tell either: claw-4's ambient
	// `acpitz` idles at 28 °C beside that 29 °C die; only under load (28 vs 68)
	// does a wrong sensor show.
	if (w.sensorPath && t.sensor) {
		const key = snapshotKey(w.sensorPath, t.idleSensors);
		const pairs = key
			? [
					['idle', t.idleSensors?.[key], t.idleC],
					['load', t.loadSensors?.[key], t.loadC],
				].filter(([, z, d]) => typeof z === 'number' && typeof d === 'number')
			: [];
		const apart = pairs.filter(([, z, d]) => Math.abs(z - d) >= SENSOR_DISAGREE_C);
		if (apart.length) {
			const said = apart
				.map(([when, z, d]) => `${z} °C ${when} while the die read ${d} °C`)
				.join(', ');
			out.push(
				f(
					health,
					'watchdog',
					BLOCKING,
					'wrong-sensor',
					`watchdog.conf watches ${w.sensorPath} (${key}), which read ${said}. It cannot ` +
						'protect this box from a thermal fault it is not looking at.',
					{
						sensorPath: w.sensorPath,
						sensorKey: key,
						readings: Object.fromEntries(
							pairs.map(([when, z, d]) => [when, { sensorC: z, dieC: d }])
						),
					}
				)
			);
		} else if (!pairs.length) {
			out.push(
				f(
					health,
					'watchdog',
					ADVISORY,
					'sensor-unjudged',
					`watchdog.conf watches ${w.sensorPath}, which ` +
						(key
							? `the thermal snapshot (${key}) holds no reading beside the die's for`
							: 'is not a sensor in the thermal snapshot') +
						', so whether it tracks the die could not be judged.',
					{ sensorPath: w.sensorPath, sensorKey: key, sensorC: w.sensorC }
				)
			);
		}
	}
	return out;
}

/**
 * The thermal snapshot's key for a watched sysfs path: `thermal_zoneN` is
 * `zone.N.<type>`. An hwmon path has no key derivable from the path alone
 * (the snapshot names it by label), so it is null: unjudged, never a pass.
 * @param {string} path
 * @param {Record<string, number> | null | undefined} sensors
 * @returns {string | null}
 */
export function snapshotKey(path, sensors) {
	const m = /^\/sys\/class\/thermal\/thermal_zone(\d+)\/temp$/.exec(path);
	if (!m) return null;
	return Object.keys(sensors ?? {}).find((k) => k.startsWith(`zone.${m[1]}.`)) ?? null;
}
