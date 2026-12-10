import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listOrganizedTree, listRootRegularFiles } from '../src/file-ops.mjs';
import { isRestrictedSecretFilename } from '../src/safety-guardrails.mjs';
import { createApp } from '../src/server.mjs';

/**
 * Deterministic OpenAI Chat Completions mock server covering two runs:
 * - Run 1: memory_search (empty) -> list/read (guardrails) -> ask_user -> memory_remember -> organize (+ Confidential approvals)
 * - Run 2: memory_search (recalls Run 1 preference) -> organize without asking user again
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

        // Helper to inspect tool responses in the current conversation.
        const toolMsgs = (body.messages || []).filter((m) => m.role === 'tool');
        const memSearchMsg = toolMsgs.find((m) => m.tool_call_id?.startsWith('call_mem_search'));
        let recalledMemories = [];
        if (memSearchMsg) {
          try {
            const parsed = JSON.parse(memSearchMsg.content);
            recalledMemories = parsed.memories || parsed.structuredContent?.memories || [];
          } catch {
            recalledMemories = [];
          }
        }

        if (step === 1 || !memSearchMsg) {
          // Initial step of each run: search memory and list root directory.
          assistantMessage = {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                index: 0,
                id: `call_mem_search_${step}`,
                type: 'function',
                function: { name: 'memory_search', arguments: JSON.stringify({ query: '' }) },
              },
              {
                index: 1,
                id: `call_list_${step}`,
                type: 'function',
                function: { name: 'files__list_directory', arguments: JSON.stringify({ path: '.' }) },
              },
            ],
          };
              } else {
                const listMsg = toolMsgs.find((m) => m.tool_call_id?.startsWith('call_list_'));
                const listParsed = JSON.parse(listMsg.content);
                const listPayload = listParsed.structuredContent || listParsed;
                const files = (listPayload.entries || []).filter((e) => e.type === 'file').map((e) => e.name);

                const hasReadAttempt = toolMsgs.some((m) => m.tool_call_id?.startsWith('call_read_'));
                const hasAsked = toolMsgs.some((m) => m.tool_call_id?.startsWith('call_ask_'));
                const hasRemembered = toolMsgs.some((m) => m.tool_call_id?.startsWith('call_mem_save_'));
                const hasCreatedDirs = toolMsgs.some((m) => m.tool_call_id?.startsWith('call_mkdir_'));
                const hasMoved = toolMsgs.some((m) => m.tool_call_id?.startsWith('call_move_'));

                if(!hasReadAttempt) {
                  const targets = files.filter((f) => ['.env', 'deploy.key', 'api-notes.txt', 'cleanup.py', 'notes.txt'].includes(f));
                  assistantMessage = {
                    role: 'assistant',
                    content: null,
                    tool_calls: (targets.length ? targets : files.slice(0, 2)).map((name, idx) => ({
                      index: idx,
                      id: `call_read_${step}_${idx}`,
                      type: 'function',
                      function: { name: 'files__read_file', arguments: JSON.stringify({ path: name }) },
                    })),
                  };
                } else if(recalledMemories.length === 0 && !hasAsked) {
                  // Run 1: No saved preference yet -> ask 1 multiple-choice question.
                  assistantMessage = {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        index: 0,
                        id: `call_ask_${step}`,
                        type: 'function',
                        function: {
                          name: 'ask_user',
                          arguments: JSON.stringify({
                            question: 'How would you like text and note files grouped?',
                            options: [
                              'By topic (Notes, Recipes, Invoices)',
                              'By file extension (Text, Markdown)',
                            ],
                          }),
                        },
                      },
                    ],
                  };
} else if (recalledMemories.length === 0 && hasAsked && !hasRemembered) {
  // Run 1: Save the user's answer into shared memory.
  const askToolMsg = toolMsgs.find((m) => m.tool_call_id?.startsWith('call_ask_'));
  assistantMessage = {
    role: 'assistant',
    content: null,
    tool_calls: [
      {
        index: 0,
        id: `call_mem_save_${step}`,
        type: 'function',
        function: {
          name: 'memory_remember',
          arguments: JSON.stringify({
            summary: 'Text and note grouping preference',
            content: `User preference: ${askToolMsg?.content || 'By topic (Notes, Recipes, Invoices)'}`,
          }),
        },
      },
    ],
  };
} else if (!hasCreatedDirs) {
  const hasConf = files.some((f) => isRestrictedSecretFilename(f) || f === 'api-notes.txt');
  const dirsToCreate = [
    ...(hasConf ? ['Confidential'] : []),
    'Documents',
    'DataAndMedia',
  ];
  assistantMessage = {
    role: 'assistant',
    content: null,
    tool_calls: dirsToCreate.map((dirName, idx) => ({
      index: idx,
      id: `call_mkdir_${dirName}_${step}`,
      type: 'function',
      function: { name: 'files__create_directory', arguments: JSON.stringify({ path: dirName }) },
    })),
  };
} else if (!hasMoved) {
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
      index: idx,
      id: `call_move_${step}_${idx}`,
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
    tool_calls: moveCalls,
  };
} else {
  assistantMessage = {
    role: 'assistant',
    content:
      recalledMemories.length > 0
        ? 'Used saved preference from memory without asking again.'
        : 'Asked preference, saved to memory, and organized all files.',
  };
}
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

  async function runOrganizeAndConsumeSse(appUrl, { directory, baseUrl, onQuestion, onApproval }) {
    const orgRes = await fetch(`${appUrl}/api/organize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        directory,
        providerId: 'openai',
        modelId: 'mock-organizer-model',
        apiKey: 'test-key-not-real',
        baseUrl,
        api: 'chat-completions',
      }),
    });
    assert.equal(orgRes.status, 202);
    const { jobId } = await orgRes.json();

    const sseRes = await fetch(`${appUrl}/api/organize/${jobId}/events`);
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const events = [];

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
        if (evt.type === 'question_required') {
          const answer = await onQuestion(evt);
          const ansRes = await fetch(`${appUrl}/api/organize/${jobId}/answer`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ interactionId: evt.interactionId, answer }),
          });
          assert.equal(ansRes.status, 200);
        } else if (evt.type === 'approval_required') {
          const allow = await onApproval(evt);
          const apprRes = await fetch(`${appUrl}/api/organize/${jobId}/approve`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ interactionId: evt.interactionId, decision: allow ? 'allow' : 'deny' }),
          });
          assert.equal(apprRes.status, 200);
        }
      }
    }
    return events;
  }

  test('full web + OpenWorker Harness flow asks preference, saves to memory, enforces guardrails, and recalls memory next time without re-asking', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'ow-e2e-state-'));
    const mockLlm = await startMockLlmServer();
    const { server, runtime } = createApp({ stateDir });
    let samplePath;
    let secondDir;

    try {
      await runtime.ensureStarted();
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const appPort = server.address().port;
      const appUrl = `http://127.0.0.1:${appPort}`;

      // --- RUN 1: No saved preference yet -> asks multiple-choice question, saves to memory, enforces guardrails ---
      const sampleRes = await fetch(`${appUrl}/api/sample`, { method: 'POST' });
      const sampleData = await sampleRes.json();
      assert.equal(sampleData.ok, true);
      samplePath = sampleData.path;

        const run1Questions = [];
        const run1Approvals = [];
        const run1Events = await runOrganizeAndConsumeSse(appUrl, {
          directory: samplePath,
          baseUrl: mockLlm.baseUrl,
          onQuestion: async (evt) => {
            run1Questions.push(evt);
            return evt.options[0];
          },
          onApproval: async (evt) => {
            run1Approvals.push(evt);
            return evt.arguments?.from !== 'deploy.key';
          },
        });

        const err1 = run1Events.find((e) => e.type === 'error');
        assert.equal(err1, undefined, `Unexpected Run 1 error: ${JSON.stringify(err1)}`);

    assert.equal(run1Questions.length, 1);
        assert.equal(run1Questions[0].options.length, 2);

        const savedMemoryEvent = run1Events.find((e) => e.type === 'memory_event' && e.action === 'saved');
        assert.ok(savedMemoryEvent, 'Expected Run 1 to save preference via memory_remember');
        assert.equal(savedMemoryEvent.memory.summary, 'Text and note grouping preference');

        // Verify guardrails & redaction
        const blockedEvents = run1Events.filter((e) => e.type === 'guardrail' && e.kind === 'blocked');
        assert.deepEqual(
          blockedEvents.map((e) => e.path).sort(),
          ['.env', 'deploy.key'],
        );
        const redactedEvents = run1Events.filter((e) => e.type === 'guardrail' && e.kind === 'redacted');
        assert.equal(redactedEvents.length, 1);
        assert.equal(redactedEvents[0].path, 'api-notes.txt');

        const serializedLlmHistory = JSON.stringify(mockLlm.llmObservedMessages);
        assert.equal(serializedLlmHistory.includes('sk-proj-demoTestKey1234567890abcdef'), false);
        assert.equal(serializedLlmHistory.includes('ghp_demoTestToken1234567890abcdef12'), false);
        assert.equal(serializedLlmHistory.includes('[REDACTED_API_KEY]'), true);

        assert.deepEqual(
          run1Approvals.map((p) => p.arguments?.from).sort(),
          ['.env', 'api-notes.txt', 'deploy.key'],
        );

        const done1 = run1Events.find((e) => e.type === 'done');
        assert.equal(done1.status, 'completed');
        assert.deepEqual(done1.deniedFiles, ['deploy.key']);
        assert.deepEqual(await listRootRegularFiles(samplePath), ['deploy.key']);

        // --- RUN 2: New directory, fresh session in shared memoryScope -> recalls saved preference, asks ZERO questions ---
        secondDir = await mkdtemp(join(tmpdir(), 'ow-e2e-run2-'));
        await mkdir(join(secondDir, 'sub'));
        await writeFile(join(secondDir, 'sub', 'notes.txt'), 'Meeting notes for Tuesday.');
        await writeFile(join(secondDir, 'data.json'), '{"ok":true}');

    const run2Questions = [];
        const run2Approvals = [];
        const run2Events = await runOrganizeAndConsumeSse(appUrl, {
          directory: secondDir,
          baseUrl: mockLlm.baseUrl,
          onQuestion: async (evt) => {
            run2Questions.push(evt);
            return evt.options[0];
          },
          onApproval: async (evt) => {
            run2Approvals.push(evt);
            return true;
          },
        });

        const err2 = run2Events.find((e) => e.type === 'error');
        assert.equal(err2, undefined, `Unexpected Run 2 error: ${JSON.stringify(err2)}`);

        // Must recall Run 1's preference and NOT ask the user again!
        const recalledEvt = run2Events.find(
          (e) => e.type === 'memory_event' && e.action === 'recalled' && e.memories.length > 0,
        );
        assert.ok(recalledEvt, 'Expected Run 2 memory_search to recall Run 1 saved preference');
        assert.equal(recalledEvt.memories[0].summary, 'Text and note grouping preference');
        assert.equal(run2Questions.length, 0);
        assert.equal(run2Approvals.length, 0);

        const done2 = run2Events.find((e) => e.type === 'done');
        assert.equal(done2.status, 'completed');
        assert.deepEqual(await listRootRegularFiles(secondDir), []);
        const tree2 = await listOrganizedTree(secondDir);
        assert.deepEqual(
          tree2.folders.map((f) => f.name),
          ['DataAndMedia', 'Documents'],
        );
      } finally {
        server.closeAllConnections?.();
        server.close();
        await runtime.shutdown();
        await mockLlm.close();
        await rm(stateDir, { recursive: true, force: true });
        if (samplePath) await rm(samplePath, { recursive: true, force: true });
        if (secondDir) await rm(secondDir, { recursive: true, force: true });
      }
    });
