import path from 'path';
import {
  UserDependencyConfig,
  ProjectConfig,
  DependencyConfig,
  UserConfig,
  Config,
  Command,
} from '@react-native-community/cli-types';
import {
  findProjectRoot,
  version,
  CLIError,
  UnknownProjectError,
} from '@react-native-community/cli-tools';
import findDependencies, {
  ResolvedDependency,
  dependencyChain,
} from './findDependencies';
import resolveReactNativePath from './resolveReactNativePath';
import {
  readConfigFromDisk,
  readConfigFromDiskAsync,
  readDependencyConfigFromDisk,
  readDependencyConfigFromDiskAsync,
} from './readConfigFromDisk';
import assign from './assign';
import merge from './merge';

function getDependencyConfig(
  root: string,
  dependencyName: string,
  finalConfig: Config,
  config: UserDependencyConfig,
  userConfig: UserConfig,
): DependencyConfig {
  return merge(
    {
      root,
      name: dependencyName,
      platforms: Object.keys(finalConfig.platforms).reduce(
        (dependency, platform) => {
          const platformConfig = finalConfig.platforms[platform];
          dependency[platform] =
            // Linking platforms is not supported
            Object.keys(config.platforms).length > 0 || !platformConfig
              ? null
              : platformConfig.dependencyConfig(
                  root,
                  config.dependency.platforms?.[platform],
                );
          return dependency;
        },
        {} as Config['platforms'],
      ),
    },
    {...userConfig.dependencies[dependencyName], root},
  ) as DependencyConfig;
}

// Try our best to figure out what version of React Native we're running. This is
// currently being used to get our deeplinks working, so it's only worried with
// the major and minor version.
function getReactNativeVersion(reactNativePath: string) {
  try {
    let semver = version.current(reactNativePath);
    if (semver) {
      // Retain only these version, since they correspond with our documentation.
      return `${semver.major}.${semver.minor}`;
    }
  } catch (e) {
    // If we don't seem to be in a well formed project, give up quietly.
    if (!(e instanceof UnknownProjectError)) {
      throw e;
    }
  }
  return 'unknown';
}

const removeDuplicateCommands = <T extends boolean>(commands: Command<T>[]) => {
  const uniqueCommandsMap = new Map();

  commands.forEach((command) => {
    uniqueCommandsMap.set(command.name, command);
  });

  return Array.from(uniqueCommandsMap.values());
};

type LoadedDependency = {
  resolution: ResolvedDependency;
  config: UserDependencyConfig;
};

/** Shares config assembly and native conflict checks between both loaders. */
function assembleConfig(
  initialConfig: Config,
  userConfig: UserConfig,
  dependencies: LoadedDependency[],
  selectedPlatform: string | undefined,
): Config {
  const packages: Map<string, LoadedDependency[]> = new Map();
  const names: Set<string> = new Set();
  const dependencyConfigs: Config['dependencies'] = assign(
    {},
    initialConfig.dependencies,
  ) as Config['dependencies'];
  let commands: Config['commands'] = initialConfig.commands;
  let platforms: Config['platforms'] = initialConfig.platforms;
  let healthChecks: Config['healthChecks'] = initialConfig.healthChecks;

  for (const dependency of dependencies) {
    const {resolution, config} = dependency;
    const {name, root, packageName} = resolution;
    const installations: LoadedDependency[] = packages.get(packageName) || [];
    installations.push(dependency);
    packages.set(packageName, installations);
    if (names.has(name)) {
      continue;
    }
    names.add(name);
    Object.defineProperty(dependencyConfigs, name, {
      enumerable: true,
      configurable: true,
      get: (): DependencyConfig =>
        getDependencyConfig(root, name, finalConfig, config, userConfig),
    });
    if (resolution.request.parent === null) {
      commands = removeDuplicateCommands([...config.commands, ...commands]);
      platforms = {
        ...platforms,
        ...(selectedPlatform && config.platforms[selectedPlatform]
          ? {[selectedPlatform]: config.platforms[selectedPlatform]}
          : !selectedPlatform
          ? config.platforms
          : undefined),
      };
      healthChecks = [...healthChecks, ...config.healthChecks];
    }
  }

  const finalConfig: Config = assign({}, initialConfig, {
    dependencies: dependencyConfigs,
    commands,
    platforms,
    healthChecks,
  }) as Config;

  for (const [name, installations] of packages) {
    if (installations.length < 2) {
      continue;
    }
    const native: boolean =
      name === 'react-native' ||
      installations.some(({resolution, config}) => {
        const dependency: DependencyConfig = getDependencyConfig(
          resolution.root,
          resolution.name,
          finalConfig,
          config,
          userConfig,
        );
        return Object.values(dependency.platforms).some(Boolean);
      });
    if (native) {
      const details: string = installations
        .map(
          ({resolution}) =>
            `${resolution.version || 'unknown version'} at ${
              resolution.root
            } (${dependencyChain(resolution.request)})`,
        )
        .join('; ');
      throw new CLIError(
        `Multiple installations of native dependency ${name}: ${details}. ` +
          'Align dependency versions using your package manager overrides or resolutions and reinstall. ' +
          'JavaScript and native code must resolve to the same installation.',
      );
    }
  }
  return finalConfig;
}

/**
 * Loads CLI configuration
 */
export default function loadConfig({
  projectRoot = findProjectRoot(),
  selectedPlatform,
}: {
  projectRoot?: string;
  selectedPlatform?: string;
}): Config {
  let lazyProject: ProjectConfig;
  const userConfig = readConfigFromDisk(projectRoot);

  const initialConfig: Config = {
    root: projectRoot,
    get reactNativePath() {
      return userConfig.reactNativePath
        ? path.resolve(projectRoot, userConfig.reactNativePath)
        : resolveReactNativePath(projectRoot);
    },
    get reactNativeVersion() {
      return getReactNativeVersion(initialConfig.reactNativePath);
    },
    dependencies: userConfig.dependencies,
    commands: userConfig.commands,
    healthChecks: userConfig.healthChecks || [],
    platforms: userConfig.platforms,
    assets: userConfig.assets,
    get project() {
      if (lazyProject) {
        return lazyProject;
      }

      lazyProject = {};
      for (const platform in finalConfig.platforms) {
        const platformConfig = finalConfig.platforms[platform];
        if (platformConfig) {
          lazyProject[platform] = platformConfig.projectConfig(
            projectRoot,
            userConfig.project[platform] || {},
          );
        }
      }

      return lazyProject;
    },
  };

  const dependencies: LoadedDependency[] = findDependencies(
    projectRoot,
    userConfig.dependencies,
  ).map(
    (resolution): LoadedDependency => ({
      resolution,
      config: readDependencyConfigFromDisk(resolution.root, resolution.name),
    }),
  );
  const finalConfig: Config = assembleConfig(
    initialConfig,
    userConfig,
    dependencies,
    selectedPlatform,
  );

  return finalConfig;
}

/**
 * Load CLI configuration asynchronously, which supports reading ESM modules.
 */

export async function loadConfigAsync({
  projectRoot = findProjectRoot(),
  selectedPlatform,
}: {
  projectRoot?: string;
  selectedPlatform?: string;
}): Promise<Config> {
  let lazyProject: ProjectConfig;
  const userConfig = await readConfigFromDiskAsync(projectRoot);

  const initialConfig: Config = {
    root: projectRoot,
    get reactNativePath() {
      return userConfig.reactNativePath
        ? path.resolve(projectRoot, userConfig.reactNativePath)
        : resolveReactNativePath(projectRoot);
    },
    get reactNativeVersion() {
      return getReactNativeVersion(initialConfig.reactNativePath);
    },
    dependencies: userConfig.dependencies,
    commands: userConfig.commands,
    healthChecks: userConfig.healthChecks || [],
    platforms: userConfig.platforms,
    assets: userConfig.assets,
    get project() {
      if (lazyProject) {
        return lazyProject;
      }

      lazyProject = {};
      for (const platform in finalConfig.platforms) {
        const platformConfig = finalConfig.platforms[platform];
        if (platformConfig) {
          lazyProject[platform] = platformConfig.projectConfig(
            projectRoot,
            userConfig.project[platform] || {},
          );
        }
      }

      return lazyProject;
    },
  };

  const dependencies: LoadedDependency[] = [];
  for (const resolution of findDependencies(
    projectRoot,
    userConfig.dependencies,
  )) {
    dependencies.push({
      resolution,
      config: await readDependencyConfigFromDiskAsync(
        resolution.root,
        resolution.name,
      ),
    });
  }
  const finalConfig: Config = assembleConfig(
    initialConfig,
    userConfig,
    dependencies,
    selectedPlatform,
  );

  return finalConfig;
}
