import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspectDirectory, resolveTargetDirectory } from './file-ops.mjs';
import { OrganizerRuntime, PROVIDER_PRESETS } from './organizer-agent.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');
const PUBLIC_DIR = join(PROJECT_ROOT, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

function loadLocalEnvFiles() {
  if (typeof process.loadEnvFile !== 'function') return;
  for (const envPath of [join(homedir(), '.env'), join(PROJECT_ROOT, '.env')]) {
    try {
      process.loadEnvFile(envPath);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.warn(`Warning: could not load ${envPath}: ${err.message}`);
      }
    }
  }
}

async function readJsonBody(req, maxBytes = 65536) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error('Request body too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function createSampleFolder() {
  const sampleRoot = await mkdtemp(join(tmpdir(), 'openworker-sample-'));
  await mkdir(join(sampleRoot, 'old-notes', 'archive'), { recursive: true });
  await mkdir(join(sampleRoot, 'misc-downloads'), { recursive: true });

  await writeFile(
    join(sampleRoot, 'q3-invoice-cloud.txt'),
    'Invoice #4821\nVendor: CloudHost Inc.\nAmount: $128.40\nDate: 2026-09-14\nCategory: Billing\n',
  );
  await writeFile(
    join(sampleRoot, 'old-notes', 'meeting-sync.md'),
    '# Weekly Engineering Sync\n- Reviewed API latency targets\n- Action item: ship file organizer\n',
  );
  await writeFile(
    join(sampleRoot, 'old-notes', 'archive', 'pasta-recipe.txt'),
    'Garlic Lemon Pasta\nIngredients: 200g spaghetti, 3 cloves garlic, olive oil, lemon zest, parmesan.\n',
  );
  await writeFile(
    join(sampleRoot, 'old-notes', 'archive', 'notes.txt'),
    'Project roadmap ideas for Q4: focus on streaming UI and safer filesystem checks.\n',
  );
  await writeFile(
    join(sampleRoot, 'misc-downloads', 'notes.txt'),
    'Grocery list: coffee beans, oat milk, apples, sourdough bread.\n',
  );
  await writeFile(
    join(sampleRoot, 'misc-downloads', 'metrics.csv'),
    'date,requests,errors\n2026-10-01,1240,2\n2026-10-02,1580,1\n',
  );
  await writeFile(
    join(sampleRoot, 'misc-downloads', 'cleanup.py'),
    'import pathlib\n\ndef count_files(root):\n    return sum(1 for p in pathlib.Path(root).rglob("*") if p.is_file())\n',
  );
  await writeFile(
    join(sampleRoot, 'config-backup.json'),
    JSON.stringify({ app: 'demo-service', port: 8080, retries: 3 }, null, 2) + '\n',
  );
  // Minimal valid PNG header + NUL bytes so read_file treats it as binary.
  await writeFile(
    join(sampleRoot, 'misc-downloads', 'screenshot.png'),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
  );
  // Minimal ZIP header stub.
  await writeFile(
    join(sampleRoot, 'archive-bundle.zip'),
    Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x00, 0x00]),
  );
  // Restricted credential files & file with embedded API key for guardrail testing.
  await writeFile(
    join(sampleRoot, '.env'),
    'DATABASE_URL=postgres://localhost:5432/demo\nSTRIPE_KEY=sk_test_1234567890abcdef12345678\n',
  );
  await writeFile(
    join(sampleRoot, 'misc-downloads', 'deploy.key'),
    '-----BEGIN DEMO KEY-----\nDEMO-KEY-MATERIAL-NOT-REAL\n-----END DEMO KEY-----\n',
  );
  await writeFile(
    join(sampleRoot, 'old-notes', 'api-notes.txt'),
    'Staging integration test key:\nOPENAI_API_KEY=sk-proj-demoTestKey1234567890abcdef\nGitHub: ghp_demoTestToken1234567890abcdef12\n',
  );

  return sampleRoot;
}

export function createApp({ stateDir = join(PROJECT_ROOT, '.openworker-state'), projectRoot = PROJECT_ROOT } = {}) {
  const runtime = new OrganizerRuntime({ stateDir, projectRoot });
  const jobs = new Map();

  function buildConfigPayload() {
    const providers = Object.values(PROVIDER_PRESETS).map((preset) => ({
      id: preset.id,
      label: preset.label,
      defaultModel: preset.defaultModel,
      requiresKey: preset.requiresKey,
      hasEnvKey: Boolean(preset.apiKeyEnv && process.env[preset.apiKeyEnv]),
    }));

    let defaultProvider = 'openai';
    if (process.env.MODEL_PROVIDER && PROVIDER_PRESETS[process.env.MODEL_PROVIDER]) {
      defaultProvider = process.env.MODEL_PROVIDER;
    } else {
      const detected = providers.find((p) => p.hasEnvKey);
      if (detected) defaultProvider = detected.id;
    }

    const preset = PROVIDER_PRESETS[defaultProvider];
    return {
      defaultDirectory: 'Downloads/',
      defaultProvider,
      defaultModel: process.env.MODEL_ID || preset.defaultModel,
      providers,
    };
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = url.pathname;

      if (req.method === 'GET' && (pathname === '/' || pathname === '/styles.css' || pathname === '/app.js')) {
        const fileName = pathname === '/' ? 'index.html' : pathname.slice(1);
        const filePath = join(PUBLIC_DIR, fileName);
        const content = await readFile(filePath);
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[extname(fileName)] || 'application/octet-stream',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        });
        res.end(content);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/config') {
        sendJson(res, 200, buildConfigPayload());
        return;
      }

      if (req.method === 'GET' && pathname === '/api/inspect') {
        const dirInput = url.searchParams.get('dir') ?? 'Downloads/';
        try {
          const resolved = await resolveTargetDirectory(dirInput, { projectRoot });
          const summary = await inspectDirectory(resolved);
          sendJson(res, 200, { ok: true, ...summary });
        } catch (err) {
          sendJson(res, 200, { ok: false, error: err.message });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sample') {
        const samplePath = await createSampleFolder();
        const summary = await inspectDirectory(samplePath);
        sendJson(res, 200, { ok: true, path: samplePath, ...summary });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/organize') {
        const body = await readJsonBody(req);
        const directoryInput = typeof body.directory === 'string' && body.directory.trim() ? body.directory.trim() : 'Downloads/';
        const providerId = typeof body.providerId === 'string' ? body.providerId : 'openai';
        const modelId = typeof body.modelId === 'string' ? body.modelId : undefined;
        const apiKey = typeof body.apiKey === 'string' ? body.apiKey : undefined;
        const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl : undefined;
        const api = typeof body.api === 'string' ? body.api : undefined;

        let resolved;
        try {
          resolved = await resolveTargetDirectory(directoryInput, { projectRoot });
        } catch (err) {
          sendJson(res, 400, { error: err.message });
          return;
        }

        // Prevent overlapping active runs on the same directory.
        for (const existing of jobs.values()) {
          if (existing.active && existing.resolvedPath === resolved) {
            sendJson(res, 409, { error: `An organize run is already active for ${resolved}` });
            return;
          }
        }

        const jobId = randomUUID();
        const job = {
          id: jobId,
          resolvedPath: resolved,
          active: true,
          finished: false,
          events: [],
          clients: new Set(),
          pendingApprovals: new Map(),
          pendingQuestions: new Map(),
          cancelFn: null,
        };
        jobs.set(jobId, job);

        const pushEvent = (payload) => {
          const entry = { ...payload, ts: Date.now() };
          job.events.push(entry);
          const frame = `data: ${JSON.stringify(entry)}\n\n`;
          for (const clientRes of job.clients) {
            clientRes.write(frame);
          }
          if (entry.type === 'done' || entry.type === 'error') {
            job.active = false;
            job.finished = true;
            for (const clientRes of job.clients) {
              clientRes.end();
            }
            job.clients.clear();
          }
        };

        const requestApproval = ({ interactionId, tool, arguments: args, reason }) =>
          new Promise((resolveApproval) => {
            job.pendingApprovals.set(interactionId, {
              resolve: (allowed) => {
                job.pendingApprovals.delete(interactionId);
                resolveApproval(allowed);
              },
            });
            pushEvent({
              type: 'approval_required',
              interactionId,
              tool,
              arguments: args,
              reason,
            });
          });

        const requestQuestion = ({ interactionId, question, options }) =>
          new Promise((resolveQuestion) => {
            job.pendingQuestions.set(interactionId, {
              resolve: (answer) => {
                job.pendingQuestions.delete(interactionId);
                resolveQuestion(answer);
              },
            });
            pushEvent({
              type: 'question_required',
              interactionId,
              question,
              options,
            });
          });

        void (async () => {
          try {
            await runtime.organize({
              directoryInput,
              providerId,
              modelId,
              apiKey,
              baseUrl,
              api,
              emit: pushEvent,
              requestApproval,
              requestQuestion,
              registerCancel: (fn) => {
                job.cancelFn = fn;
              },
            });
          } catch (err) {
            pushEvent({
              type: 'error',
              message: err instanceof Error ? err.message : String(err),
            });
          } finally {
            for (const pending of job.pendingApprovals.values()) {
              pending.resolve(false);
            }
            job.pendingApprovals.clear();
            for (const pending of job.pendingQuestions.values()) {
              pending.resolve('');
            }
            job.pendingQuestions.clear();
            job.active = false;
            job.finished = true;
          }
        })();

        sendJson(res, 202, { jobId, resolvedPath: resolved });
        return;
      }

      const eventsMatch = pathname.match(/^\/api\/organize\/([^/]+)\/events$/);
      if (req.method === 'GET' && eventsMatch) {
        const job = jobs.get(eventsMatch[1]);
        if (!job) {
          sendJson(res, 404, { error: 'Job not found' });
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Content-Type-Options': 'nosniff',
        });

        for (const pastEvent of job.events) {
          res.write(`data: ${JSON.stringify(pastEvent)}\n\n`);
        }

        if (job.finished) {
          res.end();
          return;
        }

        job.clients.add(res);
        req.on('close', () => {
          job.clients.delete(res);
        });
        return;
      }

      const approveMatch = pathname.match(/^\/api\/organize\/([^/]+)\/approve$/);
      if (req.method === 'POST' && approveMatch) {
        const job = jobs.get(approveMatch[1]);
        if (!job) {
          sendJson(res, 404, { error: 'Job not found' });
          return;
        }
        const body = await readJsonBody(req);
        const interactionId = typeof body.interactionId === 'string' ? body.interactionId : '';
        const pending = job.pendingApprovals.get(interactionId);
        if (!pending) {
          sendJson(res, 404, { error: 'Pending approval not found or already resolved' });
          return;
        }
        const allowed = body.decision === 'allow' || body.decision === 'once' || body.decision === true;
        pending.resolve(allowed);
        const entry = {
          type: 'approval_resolved',
          interactionId,
          allowed,
          ts: Date.now(),
        };
        job.events.push(entry);
        const frame = `data: ${JSON.stringify(entry)}\n\n`;
        for (const clientRes of job.clients) {
          clientRes.write(frame);
        }
        sendJson(res, 200, { ok: true, allowed });
        return;
      }

      const answerMatch = pathname.match(/^\/api\/organize\/([^/]+)\/answer$/);
      if (req.method === 'POST' && answerMatch) {
        const job = jobs.get(answerMatch[1]);
        if (!job) {
          sendJson(res, 404, { error: 'Job not found' });
          return;
        }
        const body = await readJsonBody(req);
        const interactionId = typeof body.interactionId === 'string' ? body.interactionId : '';
        const answer = typeof body.answer === 'string' ? body.answer.trim() : '';
        if (!answer) {
          sendJson(res, 400, { error: 'Please select or enter an answer' });
          return;
        }
        const pending = job.pendingQuestions.get(interactionId);
        if (!pending) {
          sendJson(res, 404, { error: 'Pending question not found or already answered' });
          return;
        }
        pending.resolve(answer);
        const entry = {
          type: 'question_resolved',
          interactionId,
          answer,
          ts: Date.now(),
        };
        job.events.push(entry);
        const frame = `data: ${JSON.stringify(entry)}\n\n`;
        for (const clientRes of job.clients) {
          clientRes.write(frame);
        }
        sendJson(res, 200, { ok: true, answer });
        return;
      }

      const cancelMatch = pathname.match(/^\/api\/organize\/([^/]+)\/cancel$/);
      if (req.method === 'POST' && cancelMatch) {
        const job = jobs.get(cancelMatch[1]);
        if (!job) {
          sendJson(res, 404, { error: 'Job not found' });
          return;
        }
        for (const pending of job.pendingApprovals.values()) {
          pending.resolve(false);
        }
        job.pendingApprovals.clear();
        for (const pending of job.pendingQuestions.values()) {
          pending.resolve('');
        }
        job.pendingQuestions.clear();
        if (job.cancelFn) {
          await job.cancelFn();
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      console.error('Unhandled request error:', err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : 'Internal server error' });
      } else {
        res.end();
      }
    }
  });

  return { server, runtime };
}

async function main() {
  loadLocalEnvFiles();
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '127.0.0.1';
  const { server, runtime } = createApp();

  await runtime.ensureStarted();

  await new Promise((resolveListen) => {
    server.listen(port, host, resolveListen);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  console.log(`OpenWorker File Organizer listening at http://${host}:${actualPort}`);

  const shutdown = async () => {
    console.log('\nShutting down...');
    server.close();
    await runtime.shutdown();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
