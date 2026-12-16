import fs from 'fs';
import path from 'path';
import findDependencies from '../findDependencies';
import {cleanup, writeFiles, getTempDirectory} from '../../../../jest/helpers';

jest.dontMock('@react-native-community/cli-tools');

const DIR: string = getTempDirectory('recursive_dependencies');

beforeEach(() => cleanup(DIR));
afterEach(() => {
  jest.restoreAllMocks();
  cleanup(DIR);
});

test('resolves nested runtime dependencies and peers, excluding library devDependencies', () => {
  writeFiles(DIR, {
    'package.json': JSON.stringify({
      dependencies: {wrapper: '*'},
      devDependencies: {tool: '*'},
    }),
    'node_modules/tool/package.json': '{}',
    'node_modules/wrapper/package.json': JSON.stringify({
      dependencies: {native: '*'},
      devDependencies: {unused: '*'},
    }),
    'node_modules/wrapper/node_modules/native/package.json': JSON.stringify({
      peerDependencies: {peer: '*'},
    }),
    'node_modules/wrapper/node_modules/peer/package.json': '{}',
  });
  const dependencies = findDependencies(DIR, {});
  expect(dependencies.map(({name}) => name)).toEqual([
    'wrapper',
    'tool',
    'native',
    'peer',
  ]);
  expect(dependencies.find(({name}) => name === 'native')?.root).toBe(
    fs.realpathSync(path.join(DIR, 'node_modules/wrapper/node_modules/native')),
  );
});

test('retains distinct installations while deduplicating hoisted packages and cycles', () => {
  writeFiles(DIR, {
    'package.json': JSON.stringify({
      dependencies: {a: '*', b: '*', shared: '*'},
    }),
    'node_modules/a/package.json': JSON.stringify({
      dependencies: {b: '*', shared: '*'},
    }),
    'node_modules/b/package.json': JSON.stringify({
      dependencies: {a: '*', shared: '*'},
    }),
    'node_modules/shared/package.json': '{"version":"1.0.0"}',
    'node_modules/b/node_modules/shared/package.json': '{"version":"2.0.0"}',
  });
  const dependencies = findDependencies(DIR, {});
  expect(dependencies.map(({name}) => name)).toEqual([
    'a',
    'b',
    'shared',
    'shared',
  ]);
  expect(
    dependencies
      .filter(({name}) => name === 'shared')
      .map(({version}) => version),
  ).toEqual(['1.0.0', '2.0.0']);
});

test('traverses symlink targets for workspaces and pnpm packages only once', () => {
  writeFiles(DIR, {
    'package.json': '{"dependencies":{"wrapper":"*","alias":"*"}}',
    'packages/wrapper/package.json':
      '{"name":"wrapper","dependencies":{"native":"*"}}',
    'node_modules/.pnpm/native@1/node_modules/native/package.json':
      '{"name":"native"}',
  });
  fs.mkdirSync(path.join(DIR, 'packages/wrapper/node_modules'), {
    recursive: true,
  });
  fs.symlinkSync(
    path.join(DIR, 'packages/wrapper'),
    path.join(DIR, 'node_modules/wrapper'),
    'junction',
  );
  fs.symlinkSync(
    path.join(DIR, 'packages/wrapper'),
    path.join(DIR, 'node_modules/alias'),
    'junction',
  );
  fs.symlinkSync(
    path.join(DIR, 'node_modules/.pnpm/native@1/node_modules/native'),
    path.join(DIR, 'packages/wrapper/node_modules/native'),
    'junction',
  );
  const dependencies = findDependencies(DIR, {});
  expect(dependencies.map(({name}) => name)).toEqual(['wrapper', 'native']);
  expect(dependencies[1].root).toBe(
    fs.realpathSync(
      path.join(DIR, 'node_modules/.pnpm/native@1/node_modules/native'),
    ),
  );
});

test('includes installed optional dependencies and peers but permits absent ones', () => {
  writeFiles(DIR, {
    'package.json': JSON.stringify({
      dependencies: {wrapper: '*'},
      devDependencies: {uninstalledTool: '*'},
      optionalDependencies: {missing: '*', installed: '*'},
    }),
    'node_modules/installed/package.json': '{}',
    'node_modules/wrapper/package.json': JSON.stringify({
      dependencies: {overriddenOptional: '*'},
      optionalDependencies: {overriddenOptional: '*'},
      peerDependencies: {missingPeer: '*', installedPeer: '*'},
      peerDependenciesMeta: {
        missingPeer: {optional: true},
        installedPeer: {optional: true},
      },
    }),
    'node_modules/installedPeer/package.json': '{}',
  });
  expect(findDependencies(DIR, {}).map(({name}) => name)).toEqual([
    'wrapper',
    'installed',
    'installedPeer',
  ]);
});

test.each(['dependencies', 'peerDependencies'])(
  'reports missing required %s with its declaring path and chain',
  (field: string) => {
    writeFiles(DIR, {
      'package.json': '{"dependencies":{"wrapper":"*"}}',
      'node_modules/wrapper/package.json': JSON.stringify({
        [field]: {missing: '*'},
      }),
    });
    expect(() => findDependencies(DIR, {})).toThrow(
      'app -> wrapper -> missing',
    );
    expect(() => findDependencies(DIR, {})).toThrow(
      'Install the required dependency',
    );
  },
);

test('an optional peer declaration cannot make a regular dependency optional', () => {
  writeFiles(DIR, {
    'package.json': JSON.stringify({
      dependencies: {missing: '*'},
      peerDependencies: {missing: '*'},
      peerDependenciesMeta: {missing: {optional: true}},
    }),
  });
  expect(() => findDependencies(DIR, {})).toThrow(
    'Missing required dependency missing',
  );
});

test('resolves explicit roots and their dependencies without a project manifest', () => {
  writeFiles(DIR, {
    'local/package.json': '{"dependencies":{"native":"*"}}',
    'local/node_modules/native/package.json': '{}',
  });
  expect(
    findDependencies(DIR, {local: {root: './local'}}).map(({name}) => name),
  ).toEqual(['local', 'native']);
});

test('does not search an overridden library from the app root', () => {
  writeFiles(DIR, {
    'package.json': '{"dependencies":{"wrapper":"*"}}',
    'local/package.json': '{"dependencies":{"native":"*"}}',
    'local/node_modules/native/package.json': '{}',
  });
  expect(findDependencies(DIR, {wrapper: {root: './local'}})[1].root).toBe(
    fs.realpathSync(path.join(DIR, 'local/node_modules/native')),
  );
});

test('reports a missing configured root', () => {
  writeFiles(DIR, {'package.json': '{}'});
  expect(() => findDependencies(DIR, {native: {root: './missing'}})).toThrow(
    'Configured root for native does not exist',
  );
});

test('supports scoped packages whose exports hide package.json', () => {
  writeFiles(DIR, {
    'package.json': '{"dependencies":{"@scope/native":"*"}}',
    'node_modules/@scope/native/package.json': '{"exports":{".":"./index.js"}}',
  });
  expect(findDependencies(DIR, {})[0].name).toBe('@scope/native');
});

test.each(['{', '{"dependencies":[]}', '{"dependencies":{"../outside":"*"}}'])(
  'reports malformed manifests and package names: %s',
  (manifest: string) => {
    writeFiles(DIR, {'package.json': manifest});
    expect(() => findDependencies(DIR, {})).toThrow(/Invalid/);
  },
);

test('does not reuse stale results between invocations', () => {
  writeFiles(DIR, {'package.json': '{"optionalDependencies":{"native":"*"}}'});
  expect(findDependencies(DIR, {})).toEqual([]);
  writeFiles(DIR, {'node_modules/native/package.json': '{}'});
  expect(findDependencies(DIR, {}).map(({name}) => name)).toEqual(['native']);
});

test('propagates filesystem permission errors instead of treating packages as missing', () => {
  writeFiles(DIR, {'package.json': '{"optionalDependencies":{"native":"*"}}'});
  const original: typeof fs.realpathSync.native = fs.realpathSync.native;
  const error: NodeJS.ErrnoException = new Error(
    'Access denied to native package',
  );
  error.code = 'EACCES';
  jest
    .spyOn(fs.realpathSync, 'native')
    .mockImplementation((filename): string => {
      if (String(filename).endsWith(`${path.sep}native`)) {
        throw error;
      }
      return original(filename) as string;
    });
  expect(() => findDependencies(DIR, {})).toThrow(error);
});

test('reads each real package manifest once in a diamond graph', () => {
  writeFiles(DIR, {
    'package.json': '{"dependencies":{"a":"*","b":"*"}}',
    'node_modules/a/package.json': '{"dependencies":{"shared":"*"}}',
    'node_modules/b/package.json': '{"dependencies":{"shared":"*"}}',
    'node_modules/shared/package.json': '{}',
  });
  const read = jest.spyOn(fs, 'readFileSync');
  findDependencies(DIR, {});
  expect(
    read.mock.calls.filter(([filename]) =>
      String(filename).endsWith(`${path.sep}shared${path.sep}package.json`),
    ),
  ).toHaveLength(1);
});

test('traverses deep graphs without a depth cutoff', () => {
  const files: Record<string, string> = {
    'package.json': '{"dependencies":{"p0":"*"}}',
  };
  for (let index: number = 0; index < 64; index++) {
    files[`node_modules/p${index}/package.json`] = JSON.stringify({
      dependencies: index < 63 ? {[`p${index + 1}`]: '*'} : {},
    });
  }
  writeFiles(DIR, files);
  expect(findDependencies(DIR, {})).toHaveLength(64);
});

test('probes a hoisted package once when many packages depend on it', () => {
  const dependencies: Record<string, string> = {};
  const files: Record<string, string> = {
    'node_modules/shared/package.json': '{}',
  };
  for (let index: number = 0; index < 100; index++) {
    dependencies[`p${index}`] = '*';
    files[`node_modules/p${index}/package.json`] =
      '{"dependencies":{"shared":"*"}}';
  }
  files['package.json'] = JSON.stringify({dependencies});
  writeFiles(DIR, files);
  const root: string = fs.realpathSync(DIR);
  const realpath = jest.spyOn(fs.realpathSync, 'native');
  expect(findDependencies(DIR, {})).toHaveLength(101);
  expect(
    realpath.mock.calls.filter(
      ([filename]) => filename === path.join(root, 'node_modules/shared'),
    ),
  ).toHaveLength(1);
});
