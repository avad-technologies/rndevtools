import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
	NativeHelperTrustError,
	type VerifiedNativeHelper,
} from './native-helper-trust';
import {
	NativeHostClient,
	NativeHostResponseError,
} from './native-host-client';
import { SimulatorMutationCoordinator } from './simulator-mutation-coordinator';

// In production the manifest's appVersion is package.json's version and the
// host reports the constant generated into HelperVersion.swift. Reading both
// sources, instead of one literal on each side, keeps these fixtures from
// hiding drift between them.
const desktopDirectory = fileURLToPath(new URL('../../', import.meta.url));
const appVersion = (
	JSON.parse(
		readFileSync(path.join(desktopDirectory, 'package.json'), 'utf8')
	) as { version: string }
).version;
const hostVersion = declaredHostVersion();

function declaredHostVersion(): string {
	const source = readFileSync(
		path.join(
			desktopDirectory,
			'native/rndevtools-native-host/Sources/RNDevtoolsNativeHost/HelperVersion.swift'
		),
		'utf8'
	);
	const version = /static let helperVersion = "([^"]+)"/.exec(source)?.[1];
	if (!version) {
		throw new Error('HelperVersion.swift does not declare helperVersion.');
	}
	return version;
}

const verified: VerifiedNativeHelper = {
	executablePath: '/signed/rndevtools-native-host',
	verifiedAt: 1,
	manifest: {
		schemaVersion: 1,
		platform: 'darwin',
		architecture: 'arm64',
		appVersion,
		buildCommit: 'a'.repeat(40),
		protocolVersion: 2,
		compatibilityMatrixVersion: '2026-09-03-v2',
		catalog: {
			version: 'simslim-v0.16.0-364ace33-rndevtools.1-presets.3',
			upstreamRepository: 'https://github.com/MobAI-App/simslim',
			upstreamCommit: '364ace333750c62980e13365a8abc1c98fd2135b',
			patchSet: 'rndevtools.1',
			upstreamSourceManifestSha256:
				'eaef517f10003175de281c725eabd0d83c8a6ae14b896fa4b0c5ea268bda2673',
			patchSha256:
				'25f6b0cd7dd7592495c5343d1dc17d73cfbbf3650cb627676533157f70b9a59f',
			vendoredSourceManifestSha256:
				'cdc109bdd20840b12afb762103e5a1a3616483078307eede11410c1b46fc83fc',
		},
		helpers: {
			simulator: {
				name: 'rndevtools-sim-helper',
				file: 'rndevtools-sim-helper',
				sha256: 'b'.repeat(64),
				size: 1,
			},
			nativeHost: {
				name: 'rndevtools-native-host',
				file: 'rndevtools-native-host',
				sha256: 'c'.repeat(64),
				size: 1,
			},
			cli: {
				name: 'rndevtools',
				file: 'rndevtools',
				sha256: 'c'.repeat(64),
				size: 1,
			},
		},
	},
};

describe('native host client', () => {
	it('serializes gestures on one device while other devices stay responsive', async () => {
		const firstDevice = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
		const otherDevice = '11111111-2222-3333-4444-555555555555';
		const started: number[] = [];
		let unblock = () => {};
		const blocked = new Promise<void>((resolve) => {
			unblock = resolve;
		});
		const client = new NativeHostClient({
			resourceDirectory: '/signed',
			appVersion,
			verifier: async () => verified,
			runner: async (_executable, _args, options) => {
				const { requestId, payload } = JSON.parse(options?.stdin ?? '') as {
					requestId: string;
					payload: { udid: string; usage: number };
				};
				started.push(payload.usage);
				if (payload.usage === 4) {
					await blocked;
					throw new Error('First key failed');
				}
				return {
					stdout: JSON.stringify({
						protocolVersion: 5,
						requestId,
						ok: true,
						result: {
							udid: payload.udid,
							kind: 'key',
							messages: 2,
							elapsedMilliseconds: 1,
						},
					}),
					stderr: '',
					exitCode: 0,
				};
			},
		});
		const send = (udid: string, usage: number, signal?: AbortSignal) =>
			client.sendSimulatorInput(
				{ kind: 'key', udid, usage, modifiers: [] },
				signal
			);
		const first = expect(send(firstDevice, 4)).rejects.toThrow(
			'First key failed'
		);
		const cancelled = new AbortController();
		const second = send(firstDevice.toLowerCase(), 5, cancelled.signal);
		const third = send(firstDevice, 6);
		try {
			await send(otherDevice, 7);
			expect(started).toEqual([4, 7]);
			cancelled.abort(new Error('Queued input cancelled'));
			await expect(second).rejects.toThrow('Queued input cancelled');
			expect(started).toEqual([4, 7]);
		} finally {
			unblock();
			await Promise.all([first, third]);
		}
		expect(started).toEqual([4, 7, 6]);
	});

	it('rechecks agent access after waiting behind a device mutation and verifying the helper', async () => {
		const udid = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
		const coordinator = new SimulatorMutationCoordinator();
		const runner = vi.fn();
		const verifier = vi.fn(async () => verified);
		const client = new NativeHostClient({
			resourceDirectory: '/signed',
			appVersion,
			mutationCoordinator: coordinator,
			verifier,
			runner,
		});
		const assertAccess = vi.fn(() => {
			throw new Error('Device ownership changed');
		});
		let result: Promise<unknown> | undefined;
		await coordinator.runExclusive(
			udid,
			new AbortController().signal,
			async () => {
				result = expect(
					client.sendSimulatorInput(
						{ kind: 'button', udid, button: 'home' },
						undefined,
						assertAccess
					)
				).rejects.toThrow('Device ownership changed');
				await new Promise((resolve) => setTimeout(resolve, 0));
				expect(verifier).not.toHaveBeenCalled();
				expect(assertAccess).not.toHaveBeenCalled();
			}
		);
		await result;
		expect(assertAccess).toHaveBeenCalledOnce();
		expect(verifier).toHaveBeenCalledBefore(assertAccess);
		expect(runner).not.toHaveBeenCalled();
	});

	it('drops stale queued input without interrupting the current device operation', async () => {
		const udid = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
		const coordinator = new SimulatorMutationCoordinator();
		const runner = vi.fn();
		const client = new NativeHostClient({
			resourceDirectory: '/signed',
			appVersion,
			mutationCoordinator: coordinator,
			verifier: async () => verified,
			runner,
		});
		const deadline = new AbortController();
		const timeout = vi
			.spyOn(AbortSignal, 'timeout')
			.mockReturnValueOnce(deadline.signal);
		try {
			await coordinator.runExclusive(
				udid,
				new AbortController().signal,
				async () => {
					const queued = client.sendSimulatorInput({
						kind: 'button',
						udid,
						button: 'home',
					});
					deadline.abort(new Error('Queue deadline'));
					await expect(queued).rejects.toMatchObject({
						code: 'simulator_input_busy',
						retryable: true,
					});
				}
			);
			await coordinator.runExclusive(
				udid,
				new AbortController().signal,
				async () => {}
			);
			expect(runner).not.toHaveBeenCalled();
		} finally {
			timeout.mockRestore();
		}
	});

	it('brokers an exact helper mutation through protocol v4 with bounded cleanup timing', async () => {
		const helperRequest = `${JSON.stringify({
			protocolVersion: 2,
			requestId: 'mutation-1',
			operation: 'disk_cleanup',
			payload: { simulatorId: '11111111-2222-3333-4444-555555555555' },
		})}\n`;
		const runner = vi.fn(async (_executable, args, options) => {
			expect(args).toEqual([]);
			expect(options).toMatchObject({
				timeoutMs: 660_000,
				forceKillDelayMs: 120_000,
				maxOutputBytes: 8 * 1024 * 1024,
			});
			const request = JSON.parse(options.stdin ?? '') as {
				protocolVersion: number;
				requestId: string;
				operation: string;
				payload: { helperRequest: string };
			};
			expect(request).toMatchObject({
				protocolVersion: 4,
				operation: 'run_simulator_mutation',
				payload: { helperRequest },
			});
			return {
				stdout: JSON.stringify({
					protocolVersion: 4,
					requestId: request.requestId,
					ok: true,
					result: {
						helperResponse:
							'{"protocolVersion":2,"requestId":"mutation-1","ok":true,"result":{}}',
					},
				}),
				stderr: '',
				exitCode: 0,
			};
		});
		const client = new NativeHostClient({
			resourceDirectory: '/signed',
			appVersion,
			runner,
			verifier: vi.fn(async () => verified),
		});
		await expect(
			client.runSimulatorMutation(helperRequest, {
				timeoutMs: 660_000,
				forceKillDelayMs: 120_000,
			})
		).resolves.toContain('mutation-1');
	});

	it('keeps the native host error code when the host refuses a request', async () => {
		const runner = vi.fn(async (_executable, _args, options) => {
			const request = JSON.parse(options.stdin ?? '') as { requestId: string };
			return {
				stdout: JSON.stringify({
					protocolVersion: 4,
					requestId: request.requestId,
					ok: false,
					error: {
						code: 'mutation_authorization_required',
						message:
							'The desktop parent failed its live designated requirement.',
						retryable: false,
					},
				}),
				stderr: '',
				exitCode: 1,
			};
		});
		const client = new NativeHostClient({
			resourceDirectory: '/signed',
			appVersion,
			runner,
			verifier: vi.fn(async () => verified),
		});
		const failure = await client
			.runSimulatorMutation(
				'{"protocolVersion":2,"requestId":"mutation-2","operation":"disk_cleanup","payload":{"simulatorId":"11111111-2222-3333-4444-555555555555"}}\n',
				{ timeoutMs: 660_000 }
			)
			.then(
				() => undefined,
				(error: unknown) => error
			);
		// A refused attestation must stay distinguishable from a helper that died
		// mid-operation; a bare Error threw that distinction away.
		expect(failure).toBeInstanceOf(NativeHostResponseError);
		expect(failure).toMatchObject({
			code: 'mutation_authorization_required',
			retryable: false,
			message: 'The desktop parent failed its live designated requirement.',
		});
	});

	it('expects the bundled native host to report the desktop package version', () => {
		expect(
			hostVersion,
			'HelperVersion.swift is stale: run `pnpm --filter @rndevtools/desktop native:sync-version`'
		).toBe(appVersion);
	});

	it('uses bounded one-request processes and returns read-only native capabilities', async () => {
		const { operations, runner } = inspectionHost();
		const client = new NativeHostClient({
			resourceDirectory: '/signed',
			appVersion,
			runner,
			verifier: vi.fn(async () => verified),
		});
		await expect(client.inspectPermissions()).resolves.toMatchObject({
			status: 'available',
			helperVersion: appVersion,
			permissionInspection: true,
			permissionPrompting: false,
			capabilityInspection: true,
			liveCaptureSessions: false,
			imageComposition: true,
			permissions: [
				{ id: 'accessibility', value: 'granted', canPrompt: false },
				{ id: 'screen_recording', value: 'not_granted', canPrompt: false },
			],
			advanced: expect.objectContaining({
				screenCaptureKit: expect.objectContaining({
					liveWindowCapture: 'gated',
				}),
				networkExtension: expect.objectContaining({
					entitlementPresent: false,
				}),
			}),
		});
		expect(new Set(operations)).toEqual(
			new Set([
				'2:handshake',
				'3:handshake',
				'2:permission_status',
				'2:capability_status',
			])
		);
	});

	it.each([2, 3])(
		'marks the native host untrusted when its protocol v%i handshake reports another version',
		async (staleProtocol) => {
			// A host built with a version other than package.json's reads as
			// untrusted, which turns off native permission state and image
			// composition.
			const { operations, runner } = inspectionHost((protocolVersion) =>
				protocolVersion === staleProtocol ? `${appVersion}-stale` : hostVersion
			);
			const client = new NativeHostClient({
				resourceDirectory: '/signed',
				appVersion,
				runner,
				verifier: vi.fn(async () => verified),
			});
			const failure = await client.inspectPermissions().then(
				() => undefined,
				(error: unknown) => error
			);
			expect(failure).toBeInstanceOf(NativeHelperTrustError);
			expect(failure).toMatchObject({
				kind: 'untrusted',
				message: 'Native host handshake does not match its verified manifest.',
			});
			expect(new Set(operations)).toEqual(
				new Set(['2:handshake', '3:handshake'])
			);
		}
	);

	it('stages bounded inputs and commits a protocol-v3 composition without path disclosure', async () => {
		const temporaryDirectory = await mkdtemp(
			path.join(tmpdir(), 'native-composer-')
		);
		const workspaceDirectory = path.join(temporaryDirectory, 'workspaces');
		const sourcePath = path.join(temporaryDirectory, 'source.png');
		const outputPath = path.join(temporaryDirectory, 'result.png');
		await writeFile(sourcePath, Buffer.from('source'));
		try {
			const runner = vi.fn(async (_executable, args, options) => {
				expect(args).toEqual([]);
				const request = JSON.parse(options.stdin ?? '') as {
					protocolVersion: number;
					requestId: string;
					operation: string;
					payload: {
						workspaceToken: string;
						primaryInput: string;
						output: string;
					};
				};
				expect(request).toMatchObject({
					protocolVersion: 3,
					operation: 'compose_image',
					payload: { primaryInput: 'primary.png', output: 'output.png' },
				});
				expect(options.stdin).not.toContain(temporaryDirectory);
				const bytes = Buffer.from('rendered');
				await writeFile(
					path.join(
						workspaceDirectory,
						request.payload.workspaceToken,
						'outputs',
						request.payload.output
					),
					bytes
				);
				return {
					stdout: JSON.stringify({
						protocolVersion: 3,
						requestId: request.requestId,
						ok: true,
						result: {
							operation: 'compose_image',
							outputName: 'output.png',
							outputFormat: 'png',
							width: 1_290,
							height: 2_796,
							byteCount: bytes.byteLength,
							inputCount: 1,
							composition: 'single',
							metadataRendered: false,
							bezelStyle: 'none',
							atomicCommit: true,
						},
					}),
					stderr: '',
					exitCode: 0,
				};
			});
			const client = new NativeHostClient({
				resourceDirectory: '/signed',
				appVersion,
				compositionWorkspaceDirectory: workspaceDirectory,
				runner,
				verifier: vi.fn(async () => verified),
			});
			await client.compose(
				{
					primaryPath: sourcePath,
					outputPath,
					recipe: {
						outputFormat: 'png',
						canvas: {
							size: { mode: 'pixels', width: 1_290, height: 2_796 },
							background: { kind: 'solid', color: '#000000' },
						},
						layout: {
							padding: { top: 80, right: 80, bottom: 80, left: 80 },
							contentMode: 'fit',
							rotation: 0,
							cornerRadius: 48,
							bezel: 'none',
						},
					},
				},
				new AbortController().signal
			);
			expect(await readFile(outputPath, 'utf8')).toBe('rendered');
			expect(runner).toHaveBeenCalledOnce();
		} finally {
			await rm(temporaryDirectory, { force: true, recursive: true });
		}
	});
});

/**
 * A fake native host for the inspection flow: the protocol v2 and v3
 * handshakes, permission status and capability status. Each handshake reports
 * `helperVersion(protocolVersion)`, by default the real generated host version.
 */
function inspectionHost(
	helperVersion: (protocolVersion: number) => string = () => hostVersion
) {
	const operations: string[] = [];
	const runner = vi.fn(async (_executable, args, options) => {
		expect(args).toEqual([]);
		const request = JSON.parse(options.stdin ?? '') as {
			requestId: string;
			operation: string;
			protocolVersion: number;
		};
		operations.push(`${request.protocolVersion}:${request.operation}`);
		const result =
			request.operation === 'handshake'
				? {
						helperVersion: helperVersion(request.protocolVersion),
						protocolVersion: request.protocolVersion,
						capabilities: {
							operations:
								request.protocolVersion === 3
									? [
											'handshake',
											'permission_status',
											'capability_status',
											'compose_image',
										]
									: ['handshake', 'permission_status', 'capability_status'],
							permissionInspection: true,
							permissionPrompting: false,
							simulatorMutation: false,
							runtimeDownloads: false,
							capabilityInspection: true,
							liveCaptureSessions: false,
							...(request.protocolVersion === 3
								? { imageComposition: true }
								: {}),
						},
					}
				: request.operation === 'permission_status'
					? {
							statuses: [
								{ id: 'accessibility', value: 'granted', canPrompt: false },
								{
									id: 'screen_recording',
									value: 'not_granted',
									canPrompt: false,
								},
							],
						}
					: capabilityStatusFixture;
		return {
			stdout: JSON.stringify({
				protocolVersion: request.protocolVersion,
				requestId: request.requestId,
				ok: true,
				result,
			}),
			stderr: '',
			exitCode: 0,
		};
	});
	return { operations, runner };
}

const capabilityStatusFixture = {
	checkedAtMilliseconds: 1_787_987_200_000,
	architecture: 'arm64',
	operatingSystemVersion: '26.0.0',
	screenCaptureKit: {
		frameworkAvailable: true,
		screenRecordingPermission: 'not_granted',
		liveWindowCapture: 'gated',
		systemAudioCapture: 'gated',
		microphoneCapture: 'gated',
		requestableFrameRates: [30, 60, 120],
		windowEnumerationPerformed: false,
		contentPickerPresented: false,
		persistentSessionOperationsExposed: false,
	},
	avFoundation: {
		frameworkAvailable: true,
		cameraPermission: 'not_determined',
		microphonePermission: 'denied',
		cameraDeviceAvailable: true,
		microphoneDeviceAvailable: true,
		cameraCapture: 'gated',
		microphoneCapture: 'gated',
		permissionRequestsPerformed: false,
	},
	videoToolbox: {
		frameworkAvailable: true,
		referenceWidth: 1920,
		referenceHeight: 1080,
		probeKind: 'hardware_realtime_configuration_acceptance',
		codecs: [
			{
				id: 'h264',
				hardwareEncodeSupported: true,
				hardwareDecodeSupported: true,
				sessionCreationStatus: 0,
				acceptedRealtimeConfigurationFrameRates: [30, 60],
			},
		],
		framesEncoded: 0,
	},
	accessibility: {
		frameworkAvailable: true,
		permission: 'granted',
		elementInspection: 'available',
		permissionPromptPerformed: false,
	},
	buildInsights: {
		fseventsFrameworkAvailable: true,
		currentEventID: '123',
		pathScopedObservation: 'available',
		protectedPathObservation: 'gated',
		requiresExplicitSourceRoots: true,
		fullDiskAccessPreflightAvailable: false,
		sourceRootsInspected: false,
		xcodeProcessesLaunched: false,
	},
	networkExtension: {
		frameworkAvailable: true,
		vpnManagerAPIAvailable: true,
		packetTunnelProviderAPIAvailable: true,
		appProxyProviderAPIAvailable: true,
		contentFilterAPIAvailable: true,
		entitlementPresent: false,
		configurationInspection: 'gated',
		trafficInterception: 'gated',
		preferenceReadsPerformed: false,
	},
	safety: {
		permissionPrompts: false,
		externalStateMutations: false,
		contentEnumerated: false,
		persistentSessions: false,
		networkPreferencesRead: false,
	},
} as const;
