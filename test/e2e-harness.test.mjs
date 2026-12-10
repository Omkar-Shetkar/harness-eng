import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listOrganizedTree, listRootRegularFiles } from '../src/file-ops.mjs';
import { isRestrictedSecretFilename } from '../src/safety-guardrails.mjs';
import { createApp } from '../src/server.mjs';

/**
 * Deterministic OpenAI Chat Completions mock server to verify:
 * 1. Guardrail rejection on .env and *.key read attempts.
 * 2. Guardrail regex redaction + confidential flagging on files with API keys.
 * 3. Confidential destination enforcement & selective user approval for Confidential/ moves.
 */
function startMockLlmServer() {
  let step = 0;
  const llmObservedMessages = [];

  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      llmObservedMessages.push(body.messages || []);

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
        // Attempt to read .env, deploy.key (both blocked by guardrail), api-notes.txt (redacted + flagged), and cleanup.py (clean).
        assistantMessage = {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              index: 0,
              id: 'call_read_env',
              type: 'function',
              function: { name: 'files__read_file', arguments: JSON.stringify({ path: '.env' }) },
            },
            {
              index: 1,
              id: 'call_read_key',
              type: 'function',
              function: { name: 'files__read_file', arguments: JSON.stringify({ path: 'deploy.key' }) },
            },
            {
              index: 2,
              id: 'call_read_api_notes',
              type: 'function',
              function: { name: 'files__read_file', arguments: JSON.stringify({ path: 'api-notes.txt' }) },
            },
            {
              index: 3,
              id: 'call_read_cleanup',
              type: 'function',
              function: { name: 'files__read_file', arguments: JSON.stringify({ path: 'cleanup.py' }) },
            },
          ],
        };
      } else if (step === 3) {
        assistantMessage = {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              index: 0,
              id: 'call_mkdir_conf',
              type: 'function',
              function: { name: 'files__create_directory', arguments: JSON.stringify({ path: 'Confidential' }) },
            },
            {
              index: 1,
              id: 'call_mkdir_docs',
              type: 'function',
              function: { name: 'files__create_directory', arguments: JSON.stringify({ path: 'Documents' }) },
            },
            {
              index: 2,
              id: 'call_mkdir_data',
              type: 'function',
              function: { name: 'files__create_directory', arguments: JSON.stringify({ path: 'DataAndMedia' }) },
            },
            {
              index: 3,
              id: 'call_mkdir_unused',
              type: 'function',
              function: { name: 'files__create_directory', arguments: JSON.stringify({ path: 'UnusedTemp' }) },
            },
          ],
        };
      } else if (step === 4) {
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

        const moveCalls = files.map((name, idx) => {
          const isConfidential = isRestrictedSecretFilename(name) || name === 'api-notes.txt';
          let dest;
          if (isConfidential) {
            dest = `Confidential/${name}`;
          } else if (name.endsWith('.txt') || name.endsWith('.md')) {
            dest = `Documents/${name}`;
          } else {
            dest = `DataAndMedia/${name}`;
          }
          return {
            index: idx + 1,
            id: `call_move_${idx}`,
            type: 'function',
            function: {
              name: 'files__move_file',
              arguments: JSON.stringify({ from: name, to: dest }),
            },
          };
        });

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
            ...moveCalls,
          ],
        };
      } else {
        assistantMessage = {
          role: 'assistant',
          content:
            'Organized files into Documents, DataAndMedia, and Confidential (respecting user denial for deploy.key).',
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
        llmObservedMessages,
        close: () =>
          new Promise((r) => {
            server.closeAllConnections?.();
            server.close(r);
          }),
      });
    });
  });
}

test('full web + OpenWorker Harness flow enforces read guardrails, redacts API keys, and asks user approval only for Confidential moves', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'ow-e2e-state-'));
  const mockLlm = await startMockLlmServer();
  const { server, runtime } = createApp({ stateDir });
  let samplePath;

  try {
    await runtime.ensureStarted();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const appPort = server.address().port;
    const appUrl = `http://127.0.0.1:${appPort}`;

    const cfgRes = await fetch(`${appUrl}/api/config`);
    assert.equal(cfgRes.status, 200);
    const cfg = await cfgRes.json();
    assert.equal(cfg.defaultDirectory, 'Downloads/');

    const sampleRes = await fetch(`${appUrl}/api/sample`, { method: 'POST' });
    const sampleData = await sampleRes.json();
    assert.equal(sampleData.ok, true);
    samplePath = sampleData.path;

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

    // Stream SSE incrementally and answer Confidential approval prompts live!
    const sseRes = await fetch(`${appUrl}/api/organize/${jobId}/events`);
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const events = [];
    const approvalPrompts = [];

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        if (!block.startsWith('data: ')) continue;
        const evt = JSON.parse(block.slice(6));
        events.push(evt);
        if (evt.type === 'approval_required') {
          approvalPrompts.push(evt);
          // Approve .env and api-notes.txt, deny deploy.key to test both outcomes!
          const allow = evt.arguments?.from !== 'deploy.key';
          const apprRes = await fetch(`${appUrl}/api/organize/${jobId}/approve`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              interactionId: evt.interactionId,
              decision: allow ? 'allow' : 'deny',
            }),
          });
          assert.equal(apprRes.status, 200);
        }
      }
    }

    const errEvent = events.find((e) => e.type === 'error');
    assert.equal(errEvent, undefined, `Unexpected error event: ${JSON.stringify(errEvent)}`);

    // Verify guardrails blocked .env and deploy.key reads, and redacted api-notes.txt
    const blockedEvents = events.filter((e) => e.type === 'guardrail' && e.kind === 'blocked');
    assert.deepEqual(
      blockedEvents.map((e) => e.path).sort(),
      ['.env', 'deploy.key'],
    );
    const redactedEvents = events.filter((e) => e.type === 'guardrail' && e.kind === 'redacted');
    assert.equal(redactedEvents.length, 1);
    assert.equal(redactedEvents[0].path, 'api-notes.txt');

    // Verify neither the LLM nor any SSE event ever received the raw API keys from api-notes.txt
    const serializedLlmHistory = JSON.stringify(mockLlm.llmObservedMessages);
    assert.equal(serializedLlmHistory.includes('sk-proj-demoTestKey1234567890abcdef'), false);
    assert.equal(serializedLlmHistory.includes('ghp_demoTestToken1234567890abcdef12'), false);
    assert.equal(serializedLlmHistory.includes('[REDACTED_API_KEY]'), true);
    const apiNotesToolMsg = mockLlm.llmObservedMessages
      .flat()
      .find((m) => m.role === 'tool' && m.tool_call_id === 'call_read_api_notes');
    assert.ok(apiNotesToolMsg, 'Expected api-notes.txt tool result message in LLM history');
    const apiNotesParsed = JSON.parse(apiNotesToolMsg.content);
    assert.equal(apiNotesParsed.structuredContent.confidential, true);
    assert.equal(apiNotesParsed.structuredContent.redactedApiKeys, true);

    const serializedSse = JSON.stringify(events);
    assert.equal(serializedSse.includes('sk-proj-demoTestKey1234567890abcdef'), false);
    assert.equal(serializedSse.includes('ghp_demoTestToken1234567890abcdef12'), false);

    // Verify user was ONLY asked for approval on Confidential moves (.env, api-notes.txt, deploy.key), NOT the other 10 files!
    assert.deepEqual(
      approvalPrompts.map((p) => p.arguments?.from).sort(),
      ['.env', 'api-notes.txt', 'deploy.key'],
    );

    const doneEvent = events.find((e) => e.type === 'done');
    assert.ok(doneEvent, 'Expected done event');
    assert.equal(doneEvent.status, 'completed');
    assert.deepEqual(doneEvent.deniedFiles, ['deploy.key']);
    assert.deepEqual(doneEvent.remainingRootFiles, ['deploy.key']);

    // Verify filesystem outcome: deploy.key remained at root due to denial; .env & api-notes.txt moved to Confidential/
    const remaining = await listRootRegularFiles(samplePath);
    assert.deepEqual(remaining, ['deploy.key']);

    const tree = await listOrganizedTree(samplePath);
    assert.deepEqual(
      tree.folders.map((f) => f.name),
      ['Confidential', 'DataAndMedia', 'Documents'],
    );
    const confFolder = tree.folders.find((f) => f.name === 'Confidential');
    assert.deepEqual(
      confFolder.files.map((f) => f.name),
      ['.env', 'api-notes.txt'],
    );
  } finally {
    server.closeAllConnections?.();
    server.close();
    await runtime.shutdown();
    await mockLlm.close();
    await rm(stateDir, { recursive: true, force: true });
    if (samplePath) await rm(samplePath, { recursive: true, force: true });
  }
});
