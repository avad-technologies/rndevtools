import path from 'node:path';
import { UDID_PATTERN } from '../shared/simulator-protocol';
import { readBoundedText } from './supabase/bounded-read';

const OVERRIDES_ROOT = '/private/var/tmp';
const MAX_OVERRIDES_BYTES = 1024 * 1024;

/**
 * The services launchd has turned off on a Simulator, without booting it.
 *
 * `launchd_sim` runs on the Mac and keeps these overrides there, in the
 * device's directory under `/private/var/tmp`. macOS clears that directory,
 * for example in an update, and then every service is on again the next time
 * the Simulator boots. No file means no overrides, which is how SimSlim reads
 * it too. Undefined for a file that cannot be read or understood.
 */
export async function readDisabledServices(
	udid: string,
	root = OVERRIDES_ROOT
): Promise<ReadonlySet<string> | undefined> {
	if (!UDID_PATTERN.test(udid)) return undefined;
	const read = await readBoundedText(
		path.join(
			root,
			`com.apple.CoreSimulator.SimDevice.${udid.toUpperCase()}`,
			'disabled.plist'
		),
		MAX_OVERRIDES_BYTES,
		{ noFollow: true }
	);
	if (read.status === 'missing') return new Set();
	if (read.status !== 'ok') return undefined;

	// Recognize only the complete, flat boolean dictionary launchd_sim writes.
	// A partial rewrite or unfamiliar value must not look like cleared overrides.
	const plist = read.text
		.trim()
		.replace(/^<\?xml\s[^<>]*\?>\s*/, '')
		.replace(/^<!DOCTYPE\s+plist\s[^<>]*>\s*/, '');
	const dict =
		/^<plist(?:\s+version="1\.0")?>\s*<dict(?:\s*\/>|>(.*)<\/dict>)\s*<\/plist>$/s.exec(
			plist
		);
	if (!dict) return undefined;
	const entries = dict[1]?.trim() ?? '';
	// The sticky flag makes every pair start exactly where the last one ended.
	const pair = /<key>([^<>&\s]+)<\/key>\s*<(true|false)\s*\/>\s*/y;
	const disabled = new Set<string>();
	const seen = new Set<string>();
	while (pair.lastIndex < entries.length) {
		const match = pair.exec(entries);
		if (!match?.[1] || seen.has(match[1])) return undefined;
		seen.add(match[1]);
		if (match[2] === 'true') disabled.add(match[1]);
	}
	return disabled;
}
