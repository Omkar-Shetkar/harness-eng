import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  flattenAndCleanDirectory,
  listOrganizedTree,
  listRootRegularFiles,
  resolveTargetDirectory,
} from '../src/file-ops.mjs';
import { createFileTools } from '../src/file-tools.mjs';
import {
  isConfidentialDestination,
  isRestrictedSecretFilename,
  scanAndRedactApiKeys,
} from '../src/safety-guardrails.mjs';

test('flattenAndCleanDirectory flattens nested files without overwriting duplicates and deletes empty subdirs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ow-flatten-test-'));
  try {
    await mkdir(join(dir, 'a', 'b'), { recursive: true });
    await mkdir(join(dir, 'c'), { recursive: true });
    await mkdir(join(dir, 'empty-dir'), { recursive: true });

    await writeFile(join(dir, 'notes.txt'), 'root notes');
    await writeFile(join(dir, 'a', 'notes.txt'), 'a notes');
    await writeFile(join(dir, 'a', 'b', 'notes.txt'), 'b notes');
    await writeFile(join(dir, 'a', 'b', '.DS_Store'), 'junk');
    await writeFile(join(dir, 'c', 'recipe.md'), '# Pasta');

    const summary = await flattenAndCleanDirectory(dir);
    assert.equal(summary.movedFiles.length, 3);
    assert.equal(summary.removedDirs.length, 4);

    const rootFiles = await listRootRegularFiles(dir);
    assert.deepEqual(rootFiles, ['notes (1).txt', 'notes (2).txt', 'notes.txt', 'recipe.md']);

    assert.equal(await readFile(join(dir, 'notes.txt'), 'utf8'), 'root notes');
    assert.equal(await readFile(join(dir, 'notes (1).txt'), 'utf8'), 'a notes');
    assert.equal(await readFile(join(dir, 'notes (2).txt'), 'utf8'), 'b notes');

    const tree = await listOrganizedTree(dir);
    assert.equal(tree.folders.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('resolveTargetDirectory rejects protected roots and non-existent directories', async () => {
  await assert.rejects(() => resolveTargetDirectory('/'), /protected root/i);
  await assert.rejects(() => resolveTargetDirectory(homedir()), /protected root/i);
  await assert.rejects(() => resolveTargetDirectory('/tmp/definitely-does-not-exist-987654321'), /does not exist/i);
});

test('createFileTools enforces path confinement, non-overwrite moves, and binary read handling', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'ow-tools-test-')));
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'ow-outside-')));
  try {
    await writeFile(join(dir, 'hello.txt'), 'hello world');
    await writeFile(join(dir, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    await writeFile(join(outside, 'secret.txt'), 'secret');
    await symlink(join(outside, 'secret.txt'), join(dir, 'link.txt'));

    const events = [];
    const { tools } = createFileTools({
      isAuthorizedWorkspace: (root, sessionId) => root === dir && sessionId === 's1',
      onToolEvent: (e) => events.push(e),
    });
    const ctx = {
      sessionId: 's1',
      turnId: 't1',
      callId: 'c1',
      qualifiedName: 'files.test',
      workspace: dir,
      signal: new AbortController().signal,
      progress: async () => {},
    };

    const listed = await tools.list_directory.execute({ path: '.' }, ctx);
    assert.deepEqual(
      listed.entries.map((e) => e.name),
      ['hello.txt', 'image.png'],
    );

    const textRead = await tools.read_file.execute({ path: 'hello.txt' }, ctx);
    assert.equal(textRead.binary, false);
    assert.equal(textRead.text, 'hello world');

    const binRead = await tools.read_file.execute({ path: 'image.png' }, ctx);
    assert.equal(binRead.binary, true);

    await assert.rejects(() => tools.read_file.execute({ path: '../outside/secret.txt' }, ctx), /relative path/i);
    await assert.rejects(() => tools.read_file.execute({ path: 'link.txt' }, ctx), /Symbolic links/i);

    await tools.create_directory.execute({ path: 'Docs' }, ctx);
    await tools.create_directory.execute({ path: 'TempEmpty' }, ctx);
    await tools.delete_directory.execute({ path: 'TempEmpty' }, ctx);
    await assert.rejects(() => lstat(join(dir, 'TempEmpty')), /ENOENT/);

    await tools.move_file.execute({ from: 'hello.txt', to: 'Docs/hello.txt' }, ctx);
    assert.equal(await readFile(join(dir, 'Docs', 'hello.txt'), 'utf8'), 'hello world');

    // Restricted .env and *.key files rejected by read_file defense-in-depth
    await writeFile(join(dir, '.env'), 'SECRET=123');
    await writeFile(join(dir, 'prod.key'), 'KEYDATA');
    await assert.rejects(() => tools.read_file.execute({ path: '.env' }, ctx), /guardrail/i);
    await assert.rejects(() => tools.read_file.execute({ path: 'prod.key' }, ctx), /guardrail/i);

    // Non-overwriting check
    await writeFile(join(dir, 'hello.txt'), 'second copy');
    await assert.rejects(() => tools.move_file.execute({ from: 'hello.txt', to: 'Docs/hello.txt' }, ctx));
    assert.equal(await readFile(join(dir, 'Docs', 'hello.txt'), 'utf8'), 'hello world');
    assert.ok(events.length >= 6);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('safety guardrails detect secret filenames, confidential destinations, and redact API keys', () => {
  assert.equal(isRestrictedSecretFilename('.env'), true);
  assert.equal(isRestrictedSecretFilename('.env (1)'), true);
  assert.equal(isRestrictedSecretFilename('sub/server.key'), true);
  assert.equal(isRestrictedSecretFilename('notes.txt'), false);

  assert.equal(isConfidentialDestination('Confidential/.env'), true);
  assert.equal(isConfidentialDestination('confidential/secret.txt'), true);
  assert.equal(isConfidentialDestination('Documents/notes.txt'), false);

  const sample = [
    'openai: sk-proj-abcdefghijklmnopqrstuvwxyz123456',
    'anthropic: sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456',
    'google: AIzaSyDummyTestKey1234567890abcdefghijk',
    'aws: AKIAIOSFODNN7EXAMPLE',
    'github: ghp_1234567890abcdefghijklmnopqr',
    'custom: api_key="my_custom_secret_token_98765"',
  ].join('\n');

  const scanned = scanAndRedactApiKeys(sample);
  assert.equal(scanned.hasSecrets, true);
  assert.ok(scanned.detectedRules.includes('openai-api-key'));
  assert.ok(scanned.detectedRules.includes('anthropic-api-key'));
  assert.ok(scanned.detectedRules.includes('google-api-key'));
  assert.ok(scanned.detectedRules.includes('aws-access-key'));
  assert.ok(scanned.detectedRules.includes('github-token'));
  assert.ok(scanned.detectedRules.includes('labeled-secret-quoted'));
  assert.equal(scanned.redactedText.includes('sk-proj-'), false);
  assert.equal(scanned.redactedText.includes('sk-ant-'), false);
  assert.equal(scanned.redactedText.includes('AIzaSy'), false);
  assert.equal(scanned.redactedText.includes('AKIAIOSFODNN7EXAMPLE'), false);
  assert.equal(scanned.redactedText.includes('ghp_'), false);
  assert.equal(scanned.redactedText.includes('my_custom_secret_token_98765'), false);

  const clean = scanAndRedactApiKeys('Just a normal pasta recipe with olive oil and garlic.');
  assert.equal(clean.hasSecrets, false);
  assert.deepEqual(clean.detectedRules, []);
});
