// The manifest pins Electron through pnpm's catalog. Electron Builder needs
// the resolved version when it selects the binary for the target platform.
module.exports = {
	...require('../package.json').build,
	electronVersion: require('electron/package.json').version,
};
