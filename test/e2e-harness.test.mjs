import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listOrganizedTree, listRootRegularFiles } from '../src/file-ops.mjs';
import { createApp } from '../src/server.mjs';

/**
 * Deterministic OpenAI Chat Completions mock server to verify the full
 * OpenWorker Harness + Rust runtime + tools + web SSE loop end-to-end.
 */
function startMockLlmServer() {
  let step = 0;
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

      step += 1;
      let assistantMessage;

      if (step === 1) {
        assistantMessage = {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              index: 0,
              id: 'call_list_1',
              type: 'function',
              function: { name: 'files__list_directory', arguments: JSON.stringify({ path: '.' }) },
            },
          ],
        };
      } else if (step === 2) {
        const lastToolMsg = [...(body.messages || [])].reverse().find((m) => m.role === 'tool');
        const rawContent =
          typeof lastToolMsg?.content === 'string'
            ? lastToolMsg.content
            : Array.isArray(lastToolMsg?.content)
              ? lastToolMsg.content.map((p) => p.text || '').join('')
              : '{}';
        const parsed = JSON.parse(rawContent);
        const payload = parsed.structuredContent || parsed;
        const files = (payload.entries || []).filter((e) => e.type === 'file').map((e) => e.name);
        if (files.length === 0) {
          throw new Error(`Mock LLM step 2 expected files in tool message, got: ${JSON.stringify(body.messages)}`);
        }
        assistantMessage = {
          role: 'assistant',
          content: null,
          tool_calls: files.slice(0, 3).map((name, idx) => ({
            index: idx,
            id: `call_read_${idx}`,
            type: 'function',
            function: { name: 'files__read_file', arguments: JSON.stringify({ path: name }) },
          })),
        };
      } else if (step === 3) {
        assistantMessage = {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              index: 0,
              id: 'call_mkdir_docs',
              type: 'function',
              function: { name: 'files__create_directory', arguments: JSON.stringify({ path: 'Documents' }) },
            },
            {
              index: 1,
              id: 'call_mkdir_data',
              type: 'function',
              function: { name: 'files__create_directory', arguments: JSON.stringify({ path: 'DataAndMedia' }) },
            },
            {
              index: 2,
              id: 'call_mkdir_unused',
              type: 'function',
              function: { name: 'files__create_directory', arguments: JSON.stringify({ path: 'UnusedTemp' }) },
            },
          ],
        };
      } else if (step === 4) {
        // Delete the unused directory, and deliberately leave one file unmoved on turn 1 to test completeness retry!
        const listToolMsg = (body.messages || []).find(
          (m) => m.role === 'tool' && typeof m.content === 'string' && m.content.includes('"entries"'),
        );
        const rawList =
          typeof listToolMsg?.content === 'string'
            ? listToolMsg.content
            : Array.isArray(listToolMsg?.content)
              ? listToolMsg.content.map((p) => p.text || '').join('')
              : '{}';
        const parsed = JSON.parse(rawList);
        const payload = parsed.structuredContent || parsed;
        const files = (payload.entries || []).filter((e) => e.type === 'file').map((e) => e.name);
        const allExceptLast = files.slice(0, -1);

        assistantMessage = {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              index: 0,
              id: 'call_rmdir_unused',
              type: 'function',
              function: { name: 'files__delete_directory', arguments: JSON.stringify({ path: 'UnusedTemp' }) },
            },
            ...allExceptLast.map((name, idx) => ({
              index: idx + 1,
              id: `call_move_${idx}`,
              type: 'function',
              function: {
                name: 'files__move_file',
                arguments: JSON.stringify({
                  from: name,
                  to: name.endsWith('.txt') || name.endsWith('.md') ? `Documents/${name}` : `DataAndMedia/${name}`,
                }),
              },
            })),
          ],
        };
      } else if (step === 5) {
        assistantMessage = {
          role: 'assistant',
          content: 'Initial pass done.',
        };
      } else if (step === 6) {
        // Follow-up verification turn triggered automatically because 1 file remained at root!
        const userText = [...(body.messages || [])].reverse().find((m) => m.role === 'user')?.content || '';
        const match = userText.match(/\[[^\]]+\]/);
        const remaining = match ? JSON.parse(match[0]) : [];
        assistantMessage = {
          role: 'assistant',
          content: null,
          tool_calls: remaining.map((name, idx) => ({
            index: idx,
            id: `call_move_rem_${idx}`,
            type: 'function',
            function: { name: 'files__move_file', arguments: JSON.stringify({ from: name, to: `DataAndMedia/${name}` }) },
          })),
        };
      } else {
        assistantMessage = {
          role: 'assistant',
          content: 'All files have been inspected and moved into Documents and DataAndMedia.',
        };
      }

      const ssePayload = [
        `data: ${JSON.stringify({
          id: `chatcmpl-${step}`,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: assistantMessage, finish_reason: null }],
        })}`,
        `data: ${JSON.stringify({
          id: `chatcmpl-${step}`,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: assistantMessage.tool_calls ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
        })}`,
        'data: [DONE]',
      ]
        .map((line) => `${line}\n\n`)
        .join('');

      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(ssePayload);
    } catch (err) {
      console.error('Mock LLM error at step', step, err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: err.message } }));
    }
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        close: () =>
          new Promise((r) => {
            server.closeAllConnections?.();
            server.close(r);
          }),
      });
    });
  });
}

test('full web + OpenWorker Harness organize flow flattens, lists tool calls over SSE, and moves every file into a subdirectory', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'ow-e2e-state-'));
  const mockLlm = await startMockLlmServer();
  const { server, runtime } = createApp({ stateDir });
  let samplePath;

  try {
    await runtime.ensureStarted();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const appPort = server.address().port;
    const appUrl = `http://127.0.0.1:${appPort}`;

    // Verify GET /api/config returns defaultDirectory: "Downloads/"
    const cfgRes = await fetch(`${appUrl}/api/config`);
    assert.equal(cfgRes.status, 200);
    const cfg = await cfgRes.json();
    assert.equal(cfg.defaultDirectory, 'Downloads/');

    // Verify invalid directory returns 400
    const badRes = await fetch(`${appUrl}/api/organize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ directory: '/tmp/nonexistent-folder-xyz-123' }),
    });
    assert.equal(badRes.status, 400);

    // Create sample folder via API
    const sampleRes = await fetch(`${appUrl}/api/sample`, { method: 'POST' });
    const sampleData = await sampleRes.json();
    assert.equal(sampleData.ok, true);
    samplePath = sampleData.path;

    // Trigger Organize
    const orgRes = await fetch(`${appUrl}/api/organize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        directory: samplePath,
        providerId: 'openai',
        modelId: 'mock-organizer-model',
        apiKey: 'test-key-not-real',
        baseUrl: mockLlm.baseUrl,
        api: 'chat-completions',
      }),
    });
    assert.equal(orgRes.status, 202);
    const { jobId } = await orgRes.json();

    // Consume SSE events
    const sseRes = await fetch(`${appUrl}/api/organize/${jobId}/events`);
    assert.equal(sseRes.status, 200);
    const rawSse = await sseRes.text();
    const events = rawSse
      .split('\n\n')
      .filter((block) => block.startsWith('data: '))
      .map((block) => JSON.parse(block.slice(6)));

    const errEvent = events.find((e) => e.type === 'error');
    assert.equal(errEvent, undefined, `Unexpected error event: ${JSON.stringify(events)}`);

    const flattenDone = events.find((e) => e.type === 'flatten_complete');
    assert.ok(flattenDone, 'Expected flatten_complete event');
    assert.equal(flattenDone.movedCount, 7);
    assert.equal(flattenDone.removedDirsCount, 3);
    assert.equal(flattenDone.rootFileCount, 10);

    const toolCallEvents = events.filter((e) => e.type === 'tool_call');
    const seenTools = new Set(toolCallEvents.map((e) => e.toolCall.tool));
    assert.ok(seenTools.has('files.list_directory'));
    assert.ok(seenTools.has('files.read_file'));
    assert.ok(seenTools.has('files.create_directory'));
    assert.ok(seenTools.has('files.delete_directory'));
    assert.ok(seenTools.has('files.move_file'));

    const doneEvent = events.find((e) => e.type === 'done');
    assert.ok(doneEvent, 'Expected done event');
    assert.equal(doneEvent.status, 'completed');
    assert.deepEqual(doneEvent.remainingRootFiles, []);

    // Verify filesystem state directly
    const remaining = await listRootRegularFiles(samplePath);
    assert.deepEqual(remaining, []);

    const tree = await listOrganizedTree(samplePath);
    assert.deepEqual(
      tree.folders.map((f) => f.name),
      ['DataAndMedia', 'Documents'],
    );
    const totalMoved = tree.folders.reduce((sum, f) => sum + f.files.length, 0);
    assert.equal(totalMoved, 10);
  } finally {
    server.closeAllConnections?.();
    server.close();
    await runtime.shutdown();
    await mockLlm.close();
    await rm(stateDir, { recursive: true, force: true });
    if (samplePath) await rm(samplePath, { recursive: true, force: true });
  }
});
