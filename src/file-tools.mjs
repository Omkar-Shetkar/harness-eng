import { link, lstat, mkdir, open, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isRestrictedSecretFilename } from './safety-guardrails.mjs';

const MAX_READ_BYTES = 65536;
const LARGE_PREVIEW_BYTES = 4096;
const MAX_LIST_ENTRIES = 500;

/**
 * Resolve a relative path strictly inside `root`, rejecting traversal,
 * drive/absolute paths, backslashes, NUL bytes, and symlinks.
 */
async function resolveScopedPath(root, value, { missingLeaf = false, allowDot = false } = {}) {
  if (typeof value !== 'string' || !value || value.includes('\0')) {
    throw new Error('Use a non-empty relative path inside the workspace');
  }
  if (value === '.') {
    if (!allowDot) throw new Error('Expected a relative path inside the workspace');
    return root;
  }
  if (
    isAbsolute(value) ||
    /^[A-Za-z]:/.test(value) ||
    value.includes('\\') ||
    value.split('/').some((part) => part === '..' || part === '' || part === '.')
  ) {
    throw new Error('Use a clean relative path inside the workspace (e.g. "notes.txt" or "Docs/notes.txt")');
  }

  const target = resolve(root, value);
  const rel = relative(root, target);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new Error('Path escapes workspace');
  }

  const parts = rel.split(sep);
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) {
        throw new Error('Symbolic links are not allowed');
      }
      if (i < parts.length - 1 && !stat.isDirectory()) {
        throw new Error('Parent path is not a directory');
      }
    } catch (err) {
      if (err.code === 'ENOENT' && missingLeaf && i === parts.length - 1) {
        return target;
      }
      throw err;
    }
  }
  return target;
}

function looksBinary(buffer) {
  const sampleLen = Math.min(buffer.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

export const TOOL_ALIASES = {
  files__list_directory: 'files.list_directory',
  files__read_file: 'files.read_file',
  files__create_directory: 'files.create_directory',
  files__delete_directory: 'files.delete_directory',
  files__move_file: 'files.move_file',
};

export function canonicalToolName(rawName) {
  if (!rawName) return 'unknown';
  return TOOL_ALIASES[rawName] ?? rawName.replace('__', '.');
}

/**
 * Create the 5 scoped file-organizing harness tools:
 * - files.list_directory
 * - files.read_file
 * - files.create_directory
 * - files.delete_directory
 * - files.move_file
 */
export function createFileTools({ isAuthorizedWorkspace, onToolEvent = () => {} }) {
  const schema = (properties) => ({
    type: 'object',
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  });
  const string = { type: 'string' };

  const makeTool = (name, description, inputSchema, executeImpl) => ({
    description,
    inputSchema,
    async execute(args, context) {
      context.signal.throwIfAborted();
      if (!context.workspace) {
        throw new Error('Missing session workspace');
      }
      const root = await realpath(context.workspace);
      if (!isAuthorizedWorkspace(root, context.sessionId)) {
        throw new Error('Unauthorized workspace');
      }

      const qualifiedName = `files.${name}`;
      onToolEvent({
        phase: 'callback_started',
        tool: qualifiedName,
        args,
        sessionId: context.sessionId,
        turnId: context.turnId,
        callId: context.callId,
        timestamp: Date.now(),
      });

      await context.progress(`Running ${qualifiedName}`);
      try {
        const result = await executeImpl(root, args);
        onToolEvent({
          phase: 'callback_finished',
          tool: qualifiedName,
          args,
          result,
          sessionId: context.sessionId,
          turnId: context.turnId,
          callId: context.callId,
          timestamp: Date.now(),
        });
        return result;
      } catch (err) {
        onToolEvent({
          phase: 'callback_error',
          tool: qualifiedName,
          args,
          error: err instanceof Error ? err.message : String(err),
          sessionId: context.sessionId,
          turnId: context.turnId,
          callId: context.callId,
          timestamp: Date.now(),
        });
        throw err;
      }
    },
  });

  return {
    namespace: 'files',
    tools: {
      list_directory: makeTool(
        'list_directory',
        'List files and subdirectories in a directory inside the target folder. Use "." for the root directory.',
        schema({ path: string }),
        async (root, { path }) => {
          const targetDir = await resolveScopedPath(root, path, { allowDot: true });
          const dirStat = await lstat(targetDir);
          if (!dirStat.isDirectory()) {
            throw new Error(`Not a directory: ${path}`);
          }
          const dirEntries = await readdir(targetDir, { withFileTypes: true });
          const entries = [];
          let omitted = 0;

          for (const entry of dirEntries.sort((a, b) => a.name.localeCompare(b.name))) {
            if (entry.isSymbolicLink() || entry.name === '.DS_Store') continue;
            if (entries.length >= MAX_LIST_ENTRIES) {
              omitted += 1;
              continue;
            }
            const entryPath = join(targetDir, entry.name);
            const stat = await lstat(entryPath);
            if (entry.isDirectory()) {
              entries.push({ name: entry.name, type: 'directory' });
            } else if (entry.isFile()) {
              entries.push({
                name: entry.name,
                type: 'file',
                sizeBytes: stat.size,
                extension: extname(entry.name).toLowerCase() || null,
              });
            }
          }

          return {
            path,
            count: entries.length,
            omitted,
            entries,
          };
        },
      ),

      read_file: makeTool(
        'read_file',
        'Inspect a file inside the target folder. Returns UTF-8 text for text files (up to 64 KiB, or a 4 KiB preview for larger files) and safe metadata for binary files. Restricted .env and *.key files are blocked by guardrails.',
        schema({ path: string }),
        async (root, { path }) => {
          if (isRestrictedSecretFilename(path)) {
            throw new Error('Blocked by guardrail: reading .env and *.key files is not allowed');
          }
          const filePath = await resolveScopedPath(root, path);
          const stat = await lstat(filePath);
          if (!stat.isFile()) {
            throw new Error(`Expected a regular file: ${path}`);
          }
          const readLimit = stat.size > MAX_READ_BYTES ? LARGE_PREVIEW_BYTES : stat.size;
          const handle = await open(filePath, 'r');
          let buffer;
          try {
            buffer = Buffer.alloc(readLimit);
            const { bytesRead } = await handle.read(buffer, 0, readLimit, 0);
            buffer = buffer.subarray(0, bytesRead);
          } finally {
            await handle.close();
          }

          const extension = extname(path).toLowerCase() || null;
          if (looksBinary(buffer)) {
            return {
              path,
              binary: true,
              sizeBytes: stat.size,
              extension,
              note: 'Binary file detected; categorize using filename and extension.',
            };
          }

          return {
            path,
            binary: false,
            sizeBytes: stat.size,
            extension,
            truncated: stat.size > MAX_READ_BYTES,
            text: buffer.toString('utf8'),
          };
        },
      ),

      create_directory: makeTool(
        'create_directory',
        'Create a subdirectory inside the target folder (for example "Documents" or "Images").',
        schema({ path: string }),
        async (root, { path }) => {
          const target = await resolveScopedPath(root, path, { missingLeaf: true });
          try {
            const existing = await lstat(target);
            if (existing.isDirectory()) {
              return { created: path, alreadyExists: true };
            }
            throw new Error(`A non-directory entry already exists at "${path}"`);
          } catch (err) {
            if (err.code !== 'ENOENT') throw err;
          }
          await mkdir(target);
          return { created: path, alreadyExists: false };
        },
      ),

      delete_directory: makeTool(
        'delete_directory',
        'Remove an empty subdirectory inside the target folder. Cannot remove the root directory.',
        schema({ path: string }),
        async (root, { path }) => {
          const target = await resolveScopedPath(root, path, { allowDot: false });
          if (target === root) {
            throw new Error('Cannot remove the root directory');
          }
          const stat = await lstat(target);
          if (!stat.isDirectory()) {
            throw new Error(`Expected a directory: ${path}`);
          }
          await rmdir(target);
          return { removed: path };
        },
      ),

      move_file: makeTool(
        'move_file',
        'Move a regular file to a new path inside a subdirectory without overwriting any existing file.',
        schema({ from: string, to: string }),
        async (root, { from, to }) => {
          const source = await resolveScopedPath(root, from);
          const destination = await resolveScopedPath(root, to, { missingLeaf: true });
          const srcStat = await lstat(source);
          if (!srcStat.isFile()) {
            throw new Error(`Expected a regular file to move: ${from}`);
          }
          if (source === destination) {
            return { moved: { from, to }, unchanged: true };
          }

          // Exclusive link prevents overwriting an existing file at destination.
          await link(source, destination);
          try {
            await unlink(source);
          } catch (err) {
            return {
              completed: false,
              destinationCreated: true,
              sourceRetained: true,
              message: `Created destination "${to}" but failed to remove "${from}": ${err.message}`,
            };
          }
          return { moved: { from, to } };
        },
      ),
    },
  };
}
