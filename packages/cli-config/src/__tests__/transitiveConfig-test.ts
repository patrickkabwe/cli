import fs from 'fs';
import os from 'os';
import path from 'path';
import {execFileSync} from 'child_process';
import {Config} from '@react-native-community/cli-types';
import loadConfig, {loadConfigAsync} from '../loadConfig';
import {cleanup, writeFiles} from '../../../../jest/helpers';

jest.dontMock('@react-native-community/cli-tools');

let DIR: string;
const IOS: string = require.resolve('@react-native-community/cli-platform-ios');
const ANDROID: string = require.resolve(
  '@react-native-community/cli-platform-android',
);
const PROJECT: string = `
  const ios = require(${JSON.stringify(IOS)});
  module.exports = {
    platforms: {ios: {projectConfig: ios.projectConfig, dependencyConfig: ios.dependencyConfig}},
  };
`;

beforeEach(() => {
  DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'transitive_config_'));
  jest.resetModules();
});
afterEach(() => cleanup(DIR));

describe.each([
  ['sync', loadConfig],
  ['async', loadConfigAsync],
] as const)('%s recursive config', (_name, loader) => {
  const load = async (): Promise<Config> => loader({projectRoot: DIR});

  test('finds a real native peer beneath a JavaScript wrapper without opt-in', async () => {
    writeFiles(DIR, {
      'react-native.config.js': PROJECT,
      'package.json': '{"dependencies":{"wrapper":"*"}}',
      'node_modules/wrapper/package.json':
        '{"peerDependencies":{"native":"*"}}',
      'node_modules/wrapper/node_modules/native/package.json':
        '{"name":"native","version":"1.0.0"}',
      'node_modules/wrapper/node_modules/native/Native.podspec': '',
    });
    const config: Config = await load();
    expect(config.dependencies.native.platforms.ios?.podspecPath).toBe(
      path.join(
        fs.realpathSync(DIR),
        'node_modules/wrapper/node_modules/native/Native.podspec',
      ),
    );
    expect(config.dependencies.native.platforms.ios?.version).toBe('1.0.0');
  });

  test('preserves a relative root override as a resolved path in the output', async () => {
    writeFiles(DIR, {
      'react-native.config.js': `${PROJECT}\nmodule.exports.dependencies = {native: {root: './local'}};`,
      'package.json': '{"dependencies":{"native":"*"}}',
      'local/package.json': '{"name":"native","version":"1.0.0"}',
      'local/Native.podspec': '',
    });
    const config: Config = await load();
    expect(config.dependencies.native.root).toBe(
      fs.realpathSync(path.join(DIR, 'local')),
    );
    expect(config.dependencies.native.platforms.ios?.podspecPath).toBe(
      path.join(fs.realpathSync(DIR), 'local/Native.podspec'),
    );
  });

  test('finds Android native packages beneath a JavaScript wrapper', async () => {
    writeFiles(DIR, {
      'react-native.config.js': `${PROJECT}
        const android = require(${JSON.stringify(ANDROID)});
        module.exports.platforms.android = {projectConfig: android.projectConfig, dependencyConfig: android.dependencyConfig};`,
      'package.json': '{"dependencies":{"wrapper":"*"}}',
      'node_modules/wrapper/package.json': '{"dependencies":{"native":"*"}}',
      'node_modules/wrapper/node_modules/native/package.json':
        '{"name":"native","version":"1.0.0"}',
      'node_modules/wrapper/node_modules/native/android/build.gradle':
        'android { namespace "com.example" }',
      'node_modules/wrapper/node_modules/native/android/src/main/AndroidManifest.xml':
        '<manifest package="com.example" />',
      'node_modules/wrapper/node_modules/native/android/src/main/java/com/example/NativePackage.java':
        'package com.example; import com.facebook.react.ReactPackage; public class NativePackage implements ReactPackage {}',
    });
    const config: Config = await load();
    expect(config.dependencies.native.platforms.android?.packageInstance).toBe(
      'new NativePackage()',
    );
    expect(config.dependencies.native.platforms.android?.sourceDir).toBe(
      path.join(
        fs.realpathSync(DIR),
        'node_modules/wrapper/node_modules/native/android',
      ),
    );
  });

  test('checks duplicates only for the selected platform', async () => {
    writeFiles(DIR, {
      'package.json':
        '{"dependencies":{"platforms":"*","wrapper":"*","native":"*"}}',
      'node_modules/platforms/package.json': '{}',
      'node_modules/platforms/react-native.config.js': `${PROJECT}
        const android = require(${JSON.stringify(ANDROID)});
        module.exports.platforms.android = {projectConfig: android.projectConfig, dependencyConfig: android.dependencyConfig};`,
      'node_modules/wrapper/package.json': '{"dependencies":{"native":"*"}}',
      'node_modules/native/package.json': '{"name":"native","version":"1.0.0"}',
      'node_modules/native/Native.podspec': '',
      'node_modules/wrapper/node_modules/native/package.json':
        '{"name":"native","version":"2.0.0"}',
      'node_modules/wrapper/node_modules/native/Native.podspec': '',
    });
    const config: Config = await loader({
      projectRoot: DIR,
      selectedPlatform: 'android',
    });
    expect(Object.keys(config.platforms)).toEqual(['android']);
    await expect(
      Promise.resolve().then(() =>
        loader({projectRoot: DIR, selectedPlatform: 'ios'}),
      ),
    ).rejects.toThrow('Multiple installations');
  });

  test.each(['1.0.0', '2.0.0'])(
    'rejects a separate native copy at version %s with both paths and chains',
    async (version: string) => {
      writeFiles(DIR, {
        'react-native.config.js': PROJECT,
        'package.json': '{"dependencies":{"native":"*","wrapper":"*"}}',
        'node_modules/native/package.json':
          '{"name":"native","version":"1.0.0"}',
        'node_modules/native/Native.podspec': '',
        'node_modules/wrapper/package.json': '{"dependencies":{"native":"*"}}',
        'node_modules/wrapper/node_modules/native/package.json': JSON.stringify(
          {name: 'native', version},
        ),
        'node_modules/wrapper/node_modules/native/Native.podspec': '',
      });
      await expect(load()).rejects.toThrow(
        'Multiple installations of native dependency native',
      );
      await expect(load()).rejects.toThrow('app -> wrapper -> native');
      await expect(load()).rejects.toThrow(
        path.join('node_modules', 'wrapper', 'node_modules', 'native'),
      );
    },
  );

  test('detects native duplicates installed under package aliases', async () => {
    writeFiles(DIR, {
      'react-native.config.js': PROJECT,
      'package.json':
        '{"dependencies":{"first":"npm:native@1","second":"npm:native@2"}}',
      'node_modules/first/package.json': '{"name":"native","version":"1.0.0"}',
      'node_modules/first/Native.podspec': '',
      'node_modules/second/package.json': '{"name":"native","version":"2.0.0"}',
      'node_modules/second/Native.podspec': '',
    });
    await expect(load()).rejects.toThrow(
      'Multiple installations of native dependency native',
    );
  });

  test('permits duplicate JavaScript packages and traverses both branches', async () => {
    writeFiles(DIR, {
      'react-native.config.js': PROJECT,
      'package.json': '{"dependencies":{"js":"*","wrapper":"*"}}',
      'node_modules/js/package.json': '{"name":"js","version":"1.0.0"}',
      'node_modules/wrapper/package.json': '{"dependencies":{"js":"*"}}',
      'node_modules/wrapper/node_modules/js/package.json':
        '{"name":"js","version":"2.0.0","dependencies":{"native":"*"}}',
      'node_modules/wrapper/node_modules/native/package.json':
        '{"version":"1.0.0"}',
      'node_modules/wrapper/node_modules/native/Native.podspec': '',
    });
    const config: Config = await load();
    expect(config.dependencies.js.root).toBe(
      fs.realpathSync(path.join(DIR, 'node_modules/js')),
    );
    expect(config.dependencies.native.platforms.ios).not.toBeNull();
  });

  test('respects platform exclusions for transitive native duplicates', async () => {
    writeFiles(DIR, {
      'react-native.config.js': `${PROJECT}\nmodule.exports.dependencies = {native: {platforms: {ios: null}}};`,
      'package.json': '{"dependencies":{"wrapper":"*","native":"*"}}',
      'node_modules/wrapper/package.json': '{"dependencies":{"native":"*"}}',
      'node_modules/native/package.json': '{"name":"native","version":"1.0.0"}',
      'node_modules/native/Native.podspec': '',
      'node_modules/wrapper/node_modules/native/package.json':
        '{"name":"native","version":"2.0.0"}',
      'node_modules/wrapper/node_modules/native/Native.podspec': '',
    });
    const config: Config = await load();
    expect(config.dependencies.native.platforms.ios).toBeNull();
  });

  test('does not register transitive CLI commands or platforms', async () => {
    writeFiles(DIR, {
      'react-native.config.js': PROJECT,
      'package.json': '{"dependencies":{"wrapper":"*"}}',
      'node_modules/wrapper/package.json': '{"dependencies":{"plugin":"*"}}',
      'node_modules/plugin/package.json': '{}',
      'node_modules/plugin/react-native.config.js':
        'module.exports = {commands: [{name: "unexpected", func() {}}], platforms: {unexpected: {}}};',
    });
    const config: Config = await load();
    expect(config.commands).toEqual([]);
    expect(Object.keys(config.platforms)).toEqual(['ios']);
  });

  test('does not swallow invalid transitive configuration errors', async () => {
    writeFiles(DIR, {
      'react-native.config.js': PROJECT,
      'package.json': '{"dependencies":{"wrapper":"*"}}',
      'node_modules/wrapper/package.json': '{"dependencies":{"native":"*"}}',
      'node_modules/native/package.json': '{}',
      'node_modules/native/react-native.config.js':
        'throw new Error("broken native configuration");',
    });
    await expect(load()).rejects.toThrow('broken native configuration');
  });
});

test('async loading supports ESM transitive dependency configuration in Node', () => {
  writeFiles(DIR, {
    'react-native.config.js': PROJECT,
    'package.json': '{"dependencies":{"wrapper":"*"}}',
    'node_modules/wrapper/package.json': '{"dependencies":{"native":"*"}}',
    'node_modules/native/package.json': '{"name":"native","version":"1.0.0"}',
    'node_modules/native/Native.podspec': '',
    'node_modules/native/react-native.config.mjs':
      'export default {dependency: {platforms: {ios: null}}};',
  });
  // Jest 26 cannot load .mjs fixtures; exercise the built entry point in Node.
  const output: string = execFileSync(
    process.execPath,
    [
      '-e',
      'require(process.argv[1]).loadConfigAsync({projectRoot: process.argv[2]}).then(config => console.log(JSON.stringify(config.dependencies.native.platforms)));',
      path.resolve(__dirname, '../../build/loadConfig.js'),
      DIR,
    ],
    {encoding: 'utf8'},
  );
  expect(JSON.parse(output)).toEqual({ios: null});
});
