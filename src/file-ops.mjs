import { lstat, link, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const OS_METADATA_FILES = new Set(['.DS_Store']);

function getProtectedRoots(projectRoot) {
  const home = resolve(homedir());
  const protectedList = [
    '/',
    home,
    '/System',
    '/Library',
    '/Applications',
    '/Users',
    '/Volumes',
    '/usr',
    '/bin',
    '/sbin',
    '/etc',
    '/var',
    '/private',
  ];
  if (projectRoot) {
    protectedList.push(resolve(projectRoot));
  }
  return new Set(protectedList.map((p) => resolve(p)));
}

/**
 * Resolve and validate a user-entered directory path.
 * Relative names like "Downloads/" resolve against the user's home directory,
 * while "./..." or "../..." resolve against the current working directory.
 */
export async function resolveTargetDirectory(rawInput, { projectRoot } = {}) {
  if (typeof rawInput !== 'string' || !rawInput.trim()) {
    throw new Error('Please enter a directory path (for example: Downloads/).');
  }
  const trimmed = rawInput.trim();
  const home = homedir();
  let candidate;
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    candidate = resolve(home, trimmed.slice(2));
  } else if (isAbsolute(trimmed)) {
    candidate = resolve(trimmed);
  } else if (trimmed === '.' || trimmed.startsWith('./') || trimmed.startsWith('../')) {
    candidate = resolve(process.cwd(), trimmed);
  } else {
    candidate = resolve(home, trimmed);
  }

  let stat;
  try {
    stat = await lstat(candidate);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error(`Directory does not exist: ${candidate}`);
    }
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Target directory cannot be a symbolic link: ${candidate}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Target path is not a directory: ${candidate}`);
  }

  const canonical = await realpath(candidate);
  const protectedRoots = getProtectedRoots(projectRoot);
  if (protectedRoots.has(canonical)) {
    throw new Error(`Refusing to organize protected root directory: ${canonical}`);
  }
  if (projectRoot) {
    const relToProject = relative(resolve(projectRoot), canonical);
    if (relToProject === '' || (!relToProject.startsWith('..') && !isAbsolute(relToProject))) {
      throw new Error(`Refusing to organize application directory: ${canonical}`);
    }
  }
  return canonical;
}

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

async function allocateUniqueRootFilename(root, desiredName) {
  let candidate = desiredName;
  if (!(await exists(join(root, candidate)))) {
    return candidate;
  }
  const ext = extname(desiredName);
  const stem = ext ? desiredName.slice(0, -ext.length) : desiredName;
  for (let i = 1; i < 10000; i++) {
    candidate = `${stem} (${i})${ext}`;
    if (!(await exists(join(root, candidate)))) {
      return candidate;
    }
  }
  throw new Error(`Could not find a unique filename at root for ${desiredName}`);
}

/**
 * Phase 1: Move every regular file from nested subdirectories to the root
 * without overwriting, then delete all now-empty subdirectories bottom-up.
 */
export async function flattenAndCleanDirectory(root, onEvent = () => {}) {
  const dirsToRemove = [];
  const nestedFiles = [];
  const skippedSymlinks = [];

  async function walk(currentDir, relPrefix) {
    const entries = (await readdir(currentDir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        skippedSymlinks.push(relPath);
        continue;
      }
      if (entry.isDirectory()) {
        dirsToRemove.push({ fullPath, relPath, depth: relPath.split('/').length });
        await walk(fullPath, relPath);
      } else if (entry.isFile()) {
        if (relPrefix) {
          nestedFiles.push({ fullPath, relPath, name: entry.name });
        }
      }
    }
  }

  await walk(root, '');

  // Move shallower files first so closer-to-root files preserve preferred names.
  nestedFiles.sort(
    (a, b) => a.relPath.split('/').length - b.relPath.split('/').length || a.relPath.localeCompare(b.relPath),
  );

  const movedFiles = [];
  for (const file of nestedFiles) {
    if (OS_METADATA_FILES.has(file.name)) {
      await unlink(file.fullPath);
      continue;
    }
    const targetName = await allocateUniqueRootFilename(root, file.name);
    const destPath = join(root, targetName);
    // Exclusive hard-link + unlink ensures an existing destination is never overwritten.
    await link(file.fullPath, destPath);
    await unlink(file.fullPath);
    movedFiles.push({ from: file.relPath, to: targetName });
    onEvent({ type: 'flatten_move', from: file.relPath, to: targetName });
  }

  // Delete deepest subdirectories first so parent directories become empty before rmdir.
  dirsToRemove.sort((a, b) => b.depth - a.depth);
  const removedDirs = [];
  for (const dir of dirsToRemove) {
    try {
      await rmdir(dir.fullPath);
      removedDirs.push(dir.relPath);
      onEvent({ type: 'flatten_rmdir', path: dir.relPath });
    } catch (err) {
      throw new Error(`Could not remove subdirectory "${dir.relPath}": ${err.message}`);
    }
  }

  const rootFiles = await listRootRegularFiles(root);
  return {
    movedFiles,
    removedDirs,
    skippedSymlinks,
    rootFiles,
  };
}

/**
 * List regular files currently in the root directory (excluding OS metadata like .DS_Store).
 */
export async function listRootRegularFiles(root) {
  const entries = await readdir(root, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && !entry.isSymbolicLink() && !OS_METADATA_FILES.has(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Non-mutating inspection for UI preview before running.
 */
export async function inspectDirectory(root) {
  let rootFiles = 0;
  let nestedFiles = 0;
  let subdirs = 0;
  const maxWalkEntries = 5000;
  let seen = 0;
  let truncated = false;

  async function walk(currentDir, isRoot) {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      seen += 1;
      if (seen > maxWalkEntries) {
        truncated = true;
        return;
      }
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        subdirs += 1;
        await walk(join(currentDir, entry.name), false);
      } else if (entry.isFile() && !OS_METADATA_FILES.has(entry.name)) {
        if (isRoot) rootFiles += 1;
        else nestedFiles += 1;
      }
    }
  }

  await walk(root, true);
  return {
    resolvedPath: root,
    rootFiles,
    nestedFiles,
    totalFiles: rootFiles + nestedFiles,
    subdirs,
    truncated,
  };
}

/**
 * Build a clean snapshot of the organized directory tree for the UI summary.
 */
export async function listOrganizedTree(root) {
  const entries = await readdir(root, { withFileTypes: true });
  const folders = [];
  const rootFiles = [];

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      const subEntries = await readdir(join(root, entry.name), { withFileTypes: true });
      const files = subEntries
        .filter((e) => !e.isSymbolicLink() && !OS_METADATA_FILES.has(e.name))
        .map((e) => ({ name: e.name, isDirectory: e.isDirectory() }))
        .sort((a, b) => a.name.localeCompare(b.name));
      folders.push({ name: entry.name, files });
    } else if (entry.isFile() && !OS_METADATA_FILES.has(entry.name)) {
      rootFiles.push(entry.name);
    }
  }

  return { root, folders, rootFiles };
}
