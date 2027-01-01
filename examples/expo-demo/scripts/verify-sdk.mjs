import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const fromDemo = createRequire(import.meta.url);
const bundled = fromDemo('expo/bundledNativeModules.json');
const fromNative = createRequire(fromDemo.resolve('react-native/package.json'));

// pnpm resolves catalog references, which Expo's manifest checker can skip.
// Check the actual renderer and React copies that Metro will see.
for (const name of ['react', 'react-native']) {
	const installed = fromDemo(`${name}/package.json`).version;
	assert.equal(
		installed,
		bundled[name],
		`${name} must match the Expo SDK's ${bundled[name]} (found ${installed})`,
	);
}
assert.equal(
	fromDemo.resolve('react'),
	fromNative.resolve('react'),
	'React Native and the app must load the same copy of React',
);

// A hoisted camera dependency can hide a broken install for a consumer that
// only uses authorization. Check the actual compiler graph, including types.
const manifest = fromDemo.resolve('typescript/package.json');
const compiler = resolve(dirname(manifest), fromDemo(manifest).bin.tsc);
const files = execFileSync(
	process.execPath,
	[compiler, '--listFilesOnly', '--noEmit'],
	{
		cwd: fileURLToPath(new URL('../', import.meta.url)),
		encoding: 'utf8',
	},
).replaceAll('\\', '/');
assert.ok(
	/\/src\/devtools\/host\.tsx$/m.test(files),
	'Expected the demo host in the typecheck',
);
assert.ok(
	!files.includes('/expo-image-picker/'),
	'The demo must typecheck without the optional image picker. Import the authorization subpath.',
);
