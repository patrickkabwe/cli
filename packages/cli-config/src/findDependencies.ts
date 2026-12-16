import fs from 'fs';
import path from 'path';
import t from 'joi';
import {CLIError} from '@react-native-community/cli-tools';
import {UserConfig} from '@react-native-community/cli-types';

type PackageManifest = {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, {optional?: boolean}>;
};

type DependencyRequest = {
  name: string;
  from: string;
  root: string | undefined;
  optional: boolean;
  parent: DependencyRequest | null;
};

export type ResolvedDependency = {
  name: string;
  packageName: string;
  version: string | undefined;
  root: string;
  request: DependencyRequest;
};

const dependencyMap = t.object().pattern(t.string(), t.string());
const manifestSchema = t
  .object({
    name: t.string(),
    version: t.string(),
    dependencies: dependencyMap,
    devDependencies: dependencyMap,
    optionalDependencies: dependencyMap,
    peerDependencies: dependencyMap,
    peerDependenciesMeta: t
      .object()
      .pattern(t.string(), t.object({optional: t.boolean()}).unknown(true)),
  })
  .unknown(true);

function readManifest(root: string): PackageManifest {
  const filename = path.join(root, 'package.json');
  const content: string = fs.readFileSync(filename, 'utf8');
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new CLIError(`Invalid JSON in ${filename}: ${error.message}`);
    }
    throw error;
  }
  const result = manifestSchema.validate(value, {convert: false});
  if (result.error) {
    throw new CLIError(
      `Invalid package manifest ${filename}: ${result.error.message}`,
    );
  }
  return result.value as PackageManifest;
}

export function dependencyChain(request: DependencyRequest): string {
  const names: string[] = [];
  let current: DependencyRequest | null = request;
  while (current) {
    names.push(current.name);
    current = current.parent;
  }
  return ['app', ...names.reverse()].join(' -> ');
}

function getRuntimeRequests(
  manifest: PackageManifest,
  root: string,
  parent: DependencyRequest | null,
): DependencyRequest[] {
  const names: Set<string> = new Set([
    ...Object.keys(manifest.dependencies || {}),
    ...Object.keys(manifest.peerDependencies || {}),
    ...Object.keys(manifest.optionalDependencies || {}),
  ]);
  return Array.from(
    names,
    (name): DependencyRequest => ({
      name,
      from: root,
      root: undefined,
      optional:
        Object.prototype.hasOwnProperty.call(
          manifest.optionalDependencies || {},
          name,
        ) ||
        (!Object.prototype.hasOwnProperty.call(
          manifest.dependencies || {},
          name,
        ) &&
          manifest.peerDependenciesMeta?.[name]?.optional === true),
      parent,
    }),
  );
}

/**
 * Resolves installed packages from their declaring package, including symlinked
 * workspaces and isolated node_modules layouts. Only the app's devDependencies
 * are entry points. Missing optional packages and uninstalled development tools
 * are allowed; required runtime dependencies must be installed.
 *
 * Breadth-first traversal preserves direct dependency precedence. Real paths
 * terminate cycles, while per-run path caching avoids repeated filesystem probes.
 * Distinct installations are retained for native duplicate validation.
 */
export default function findDependencies(
  projectRoot: string,
  overrides: UserConfig['dependencies'],
): ResolvedDependency[] {
  const root: string = fs.realpathSync.native(projectRoot);
  const manifest: PackageManifest = fs.existsSync(
    path.join(root, 'package.json'),
  )
    ? readManifest(root)
    : {};
  const runtimeRequests: DependencyRequest[] = getRuntimeRequests(
    manifest,
    root,
    null,
  );
  const requests: Map<string, DependencyRequest> = new Map();
  for (const name of Object.keys(overrides)) {
    requests.set(name, {
      name,
      from: root,
      root: overrides[name]?.root,
      optional: true,
      parent: null,
    });
  }
  for (const request of runtimeRequests) {
    requests.set(request.name, {
      ...request,
      root: overrides[request.name]?.root,
    });
  }
  for (const name of Object.keys(manifest.devDependencies || {})) {
    if (!requests.has(name)) {
      requests.set(name, {
        name,
        from: root,
        root: overrides[name]?.root,
        optional: true,
        parent: null,
      });
    }
  }

  const queue: DependencyRequest[] = Array.from(requests.values());
  const realPaths: Map<string, string | undefined> = new Map();
  const visited: Set<string> = new Set([root]);
  const resolved: ResolvedDependency[] = [];

  const realPath = (candidate: string): string | undefined => {
    if (realPaths.has(candidate)) {
      return realPaths.get(candidate);
    }
    let result: string | undefined;
    try {
      result = fs.realpathSync.native(candidate);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== 'ENOENT' &&
        (error as NodeJS.ErrnoException).code !== 'ENOTDIR'
      ) {
        throw error;
      }
    }
    realPaths.set(candidate, result);
    return result;
  };

  for (let index: number = 0; index < queue.length; index++) {
    const request: DependencyRequest = queue[index];
    if (!/^(@[^/\\.][^/\\]*\/)?[^/\\.][^/\\]*$/.test(request.name)) {
      throw new CLIError(
        `Invalid dependency name "${request.name}" declared in ${request.from}.`,
      );
    }
    let dependencyRoot: string | undefined;
    if (request.root !== undefined) {
      dependencyRoot = realPath(path.resolve(projectRoot, request.root));
      if (!dependencyRoot) {
        throw new CLIError(
          `Configured root for ${request.name} does not exist: ${request.root}.`,
        );
      }
    } else {
      let directory: string = request.from;
      while (true) {
        if (path.basename(directory) !== 'node_modules') {
          dependencyRoot = realPath(
            path.join(directory, 'node_modules', request.name),
          );
        }
        if (dependencyRoot || path.dirname(directory) === directory) {
          break;
        }
        directory = path.dirname(directory);
      }
    }
    if (!dependencyRoot) {
      if (request.optional) {
        continue;
      }
      throw new CLIError(
        `Missing required dependency ${request.name} from ${
          request.from
        } (${dependencyChain(request)}). ` +
          'Install the required dependency with your package manager and run autolinking again.',
      );
    }
    if (visited.has(dependencyRoot)) {
      continue;
    }
    visited.add(dependencyRoot);
    const dependencyManifest: PackageManifest = readManifest(dependencyRoot);
    resolved.push({
      name: request.name,
      packageName: dependencyManifest.name || request.name,
      version: dependencyManifest.version,
      root: dependencyRoot,
      request,
    });
    queue.push(
      ...getRuntimeRequests(dependencyManifest, dependencyRoot, request),
    );
  }
  return resolved;
}
