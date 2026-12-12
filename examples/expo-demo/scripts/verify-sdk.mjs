import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';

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
