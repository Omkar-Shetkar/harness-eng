const form = document.getElementById('organize-form');
const dirInput = document.getElementById('directory-input');
const sampleBtn = document.getElementById('sample-btn');
const organizeBtn = document.getElementById('organize-btn');
const stopBtn = document.getElementById('stop-btn');
const inspectStatus = document.getElementById('inspect-status');
const providerSelect = document.getElementById('provider-select');
const modelInput = document.getElementById('model-input');
const apikeyInput = document.getElementById('apikey-input');
const apikeyField = document.getElementById('apikey-field');
const envKeyHint = document.getElementById('env-key-hint');
const modelSummaryPill = document.getElementById('model-summary-pill');
const modelSettings = document.getElementById('model-settings');
const errorBanner = document.getElementById('error-banner');
const stepFlatten = document.getElementById('step-flatten');
const stepAgent = document.getElementById('step-agent');
const stepDone = document.getElementById('step-done');
const statusMessage = document.getElementById('status-message');
const toolCountPill = document.getElementById('tool-count-pill');
const toolCallsList = document.getElementById('tool-calls-list');
const usagePill = document.getElementById('usage-pill');
const flattenSummary = document.getElementById('flatten-summary');
const flattenLog = document.getElementById('flatten-log');
const assistantText = document.getElementById('assistant-text');
const folderTree = document.getElementById('folder-tree');
const approvalsPanel = document.getElementById('approvals-panel');
const approvalsList = document.getElementById('approvals-list');
const approvalCountPill = document.getElementById('approval-count-pill');
const questionsPanel = document.getElementById('questions-panel');
const questionsList = document.getElementById('questions-list');
const questionCountPill = document.getElementById('question-count-pill');
const memoryList = document.getElementById('memory-list');

let configData = null;
let activeEventSource = null;
let activeJobId = null;
let inspectTimer = null;
const toolCallCards = new Map();
const approvalCards = new Map();
const questionCards = new Map();
const memoryItems = new Map();
let totalInputTokens = 0;
let totalOutputTokens = 0;

function actionKind(toolName) {
  if (toolName.startsWith('memory_')) return 'memory';
  if (toolName === 'ask_user') return 'question';
  if (toolName.includes('list') || toolName.includes('read')) return 'read';
  if (toolName.includes('create')) return 'create';
  if (toolName.includes('delete')) return 'delete';
  if (toolName.includes('move')) return 'move';
  return 'other';
}

function showError(message) {
  if (!message) {
    errorBanner.hidden = true;
    errorBanner.textContent = '';
    return;
  }
  errorBanner.hidden = false;
  errorBanner.textContent = message;
}

function setRunningState(running) {
  organizeBtn.disabled = running;
  sampleBtn.disabled = running;
  dirInput.disabled = running;
  stopBtn.hidden = !running;
  stopBtn.disabled = !running;
}

function resetRunUI() {
  showError('');
  toolCallCards.clear();
  toolCallsList.innerHTML = '';
  const empty = document.createElement('div');
  empty.className = 'empty-state';
  empty.textContent = 'Waiting for tool calls...';
  toolCallsList.appendChild(empty);
  toolCountPill.textContent = '0 calls';

  totalInputTokens = 0;
  totalOutputTokens = 0;
  usagePill.hidden = true;
  usagePill.textContent = '';

  flattenSummary.className = 'flatten-summary empty-state';
  flattenSummary.textContent = 'Running...';
  flattenLog.innerHTML = '';
  flattenLog.hidden = true;

  assistantText.className = 'assistant-text empty-state';
  assistantText.textContent = 'Waiting for agent...';

  folderTree.className = 'folder-tree empty-state';
  folderTree.textContent = 'Waiting for completion...';

  stepFlatten.dataset.state = 'idle';
  stepAgent.dataset.state = 'idle';
  stepDone.dataset.state = 'idle';
  statusMessage.textContent = 'Starting...';

  approvalCards.clear();
  approvalsList.innerHTML = '';
  approvalsPanel.hidden = true;

  questionCards.clear();
  questionsList.innerHTML = '';
  questionsPanel.hidden = true;

  memoryItems.clear();
  memoryList.className = 'memory-list empty-state';
  memoryList.textContent = 'Checking saved preferences...';
}

function updateApprovalHeader() {
  const pendingCount = [...approvalCards.values()].filter((c) => c.card.dataset.state === 'pending').length;
  approvalCountPill.textContent = pendingCount > 0 ? `${pendingCount} pending` : 'Resolved';
  approvalCountPill.className = pendingCount > 0 ? 'pill amber' : 'pill muted';
}

function addApprovalCard(evt) {
  approvalsPanel.hidden = false;
  if (approvalCards.has(evt.interactionId)) return;

  const card = document.createElement('div');
  card.className = 'approval-card';
  card.dataset.state = 'pending';

  const top = document.createElement('div');
  top.className = 'approval-top';

  const toolBadge = document.createElement('span');
  toolBadge.className = 'tool-name';
  toolBadge.dataset.action = 'move';
  toolBadge.textContent = evt.tool;

  const stateBadge = document.createElement('span');
  stateBadge.className = 'tool-status running';
  stateBadge.textContent = 'awaiting approval';

  top.append(toolBadge, stateBadge);

  const reasonEl = document.createElement('div');
  reasonEl.className = 'approval-reason';
  reasonEl.textContent = `Reason: ${evt.reason || 'Moving file into Confidential/'}`;

  const argsEl = document.createElement('pre');
  argsEl.className = 'tool-args';
  argsEl.textContent = JSON.stringify(evt.arguments || {}, null, 2);

  const actions = document.createElement('div');
  actions.className = 'approval-actions';

  const approveBtn = document.createElement('button');
  approveBtn.type = 'button';
  approveBtn.className = 'approve-btn';
  approveBtn.textContent = 'Approve Move to Confidential';

  const denyBtn = document.createElement('button');
  denyBtn.type = 'button';
  denyBtn.className = 'danger-btn';
  denyBtn.textContent = 'Deny';

  const sendDecision = async (decision) => {
    if (!activeJobId) return;
    approveBtn.disabled = true;
    denyBtn.disabled = true;
    try {
      const res = await fetch(`/api/organize/${encodeURIComponent(activeJobId)}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ interactionId: evt.interactionId, decision }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to submit approval');
      }
    } catch (err) {
      showError(err.message);
      approveBtn.disabled = false;
      denyBtn.disabled = false;
    }
  };

  approveBtn.addEventListener('click', () => void sendDecision('allow'));
  denyBtn.addEventListener('click', () => void sendDecision('deny'));

  actions.append(approveBtn, denyBtn);
  card.append(top, reasonEl, argsEl, actions);
  approvalsList.appendChild(card);

  approvalCards.set(evt.interactionId, { card, stateBadge, approveBtn, denyBtn });
  updateApprovalHeader();
}

function resolveApprovalCard(evt) {
  const entry = approvalCards.get(evt.interactionId);
  if (!entry) return;
  entry.card.dataset.state = evt.allowed ? 'approved' : 'denied';
  entry.stateBadge.textContent = evt.allowed ? 'approved' : 'denied';
  entry.stateBadge.className = `tool-status ${evt.allowed ? 'completed' : 'denied'}`;
  entry.approveBtn.disabled = true;
  entry.denyBtn.disabled = true;
  updateApprovalHeader();
}

function updateQuestionHeader() {
  const pendingCount = [...questionCards.values()].filter((c) => c.card.dataset.state === 'pending').length;
  questionCountPill.textContent = pendingCount > 0 ? `${pendingCount} unanswered` : 'Answered';
  questionCountPill.className = pendingCount > 0 ? 'pill' : 'pill muted';
}

function addQuestionCard(evt) {
  questionsPanel.hidden = false;
  if (questionCards.has(evt.interactionId)) return;

  const card = document.createElement('div');
  card.className = 'question-card';
  card.dataset.state = 'pending';

  const top = document.createElement('div');
  top.className = 'approval-top';

  const qText = document.createElement('div');
  qText.className = 'question-text';
  qText.textContent = evt.question || 'Choose an organization preference:';

  const stateBadge = document.createElement('span');
  stateBadge.className = 'tool-status running';
  stateBadge.textContent = 'awaiting answer';

  top.append(qText, stateBadge);

  const optionsWrap = document.createElement('div');
  optionsWrap.className = 'question-options';

  const buttons = [];
  const options = Array.isArray(evt.options) ? evt.options : [];

  const submitAnswer = async (answer, clickedBtn) => {
    if (!activeJobId) return;
    for (const btn of buttons) btn.disabled = true;
    try {
      const res = await fetch(`/api/organize/${encodeURIComponent(activeJobId)}/answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ interactionId: evt.interactionId, answer }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to submit answer');
      }
      clickedBtn.classList.add('selected');
    } catch (err) {
      showError(err.message);
      for (const btn of buttons) btn.disabled = false;
    }
  };

  for (const opt of options) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'option-btn';
    btn.textContent = opt;
    btn.addEventListener('click', () => void submitAnswer(opt, btn));
    buttons.push(btn);
    optionsWrap.appendChild(btn);
  }

  card.append(top, optionsWrap);
  questionsList.appendChild(card);

  questionCards.set(evt.interactionId, { card, stateBadge, buttons });
  updateQuestionHeader();
}

function resolveQuestionCard(evt) {
  const entry = questionCards.get(evt.interactionId);
  if (!entry) return;
  entry.card.dataset.state = 'answered';
  entry.stateBadge.textContent = 'answered';
  entry.stateBadge.className = 'tool-status completed';
  for (const btn of entry.buttons) {
    btn.disabled = true;
    if (btn.textContent === evt.answer) {
      btn.classList.add('selected');
    }
  }
  if (memoryItems.size === 0) {
    memoryList.className = 'memory-list empty-state';
    memoryList.textContent = 'Preference answered — waiting for agent to save it to memory...';
  }
  updateQuestionHeader();
}

function renderMemoryItems() {
  memoryList.innerHTML = '';
  if (memoryItems.size === 0) {
    memoryList.className = 'memory-list empty-state';
    memoryList.textContent = 'No saved preferences in memory yet.';
    return;
  }
  memoryList.className = 'memory-list';
  for (const item of memoryItems.values()) {
    const box = document.createElement('div');
    box.className = 'memory-item';

    const head = document.createElement('div');
    head.className = 'memory-item-head';
    const summaryEl = document.createElement('span');
    summaryEl.textContent = item.summary || 'Preference';
    const badgeEl = document.createElement('span');
    badgeEl.className = 'pill muted';
    badgeEl.textContent = item.badge || 'memory';
    head.append(summaryEl, badgeEl);

    const body = document.createElement('div');
    body.className = 'memory-item-body';
    body.textContent = item.content || item.excerpt || '';

    box.append(head, body);
    memoryList.appendChild(box);
  }
}

function handleMemoryEvent(evt) {
  if (evt.action === 'recalled' && Array.isArray(evt.memories)) {
    for (const mem of evt.memories) {
      memoryItems.set(mem.id, { ...mem, badge: 'recalled' });
    }
  } else if ((evt.action === 'saved' || evt.action === 'updated') && evt.memory) {
    memoryItems.set(evt.memory.id, { ...evt.memory, badge: evt.action });
  }
  renderMemoryItems();
}

function summarizeResult(toolName, result) {
  if (!result || typeof result !== 'object') return '';
  if (toolName === 'ask_user') {
    return result.autoAnswered ? `Auto-applied: ${result.answer}` : `User chose: "${result.answer}"`;
  }
  if (toolName === 'memory_search' && Array.isArray(result.memories)) {
    if (result.memories.length === 0) return 'No saved preferences found in memory.';
    return `Recalled ${result.memories.length} preference(s): ${result.memories.map((m) => m.summary).join('; ')}`;
  }
  if ((toolName === 'memory_remember' || toolName === 'memory_update') && result.memory) {
    return `Saved preference: "${result.memory.summary}" — ${result.memory.content}`;
  }
  if (toolName === 'files.list_directory' && Array.isArray(result.entries)) {
    const names = result.entries.slice(0, 8).map((e) => (e.type === 'directory' ? `${e.name}/` : e.name));
    const more = result.entries.length > 8 ? ` (+${result.entries.length - 8} more)` : '';
    return `${result.count} item(s): ${names.join(', ')}${more}`;
  }
  if (toolName === 'files.read_file') {
    if (result.binary) {
      return `Binary file (${result.sizeBytes} bytes, ${result.extension || 'no ext'})`;
    }
    const preview = typeof result.text === 'string' ? result.text.replace(/\s+/g, ' ').slice(0, 140) : '';
    return `${result.sizeBytes} bytes${result.truncated ? ' (truncated)' : ''}: "${preview}"`;
  }
  if (toolName === 'files.create_directory') {
    return result.alreadyExists ? `Directory already exists: ${result.created}` : `Created ${result.created}/`;
  }
  if (toolName === 'files.delete_directory') {
    return `Removed empty directory ${result.removed}/`;
  }
  if (toolName === 'files.move_file' && result.moved) {
    return `Moved ${result.moved.from} -> ${result.moved.to}`;
  }
  return JSON.stringify(result);
}

function upsertToolCard(toolCall) {
  if (toolCallCards.size === 0) {
    toolCallsList.innerHTML = '';
  }

  let entry = toolCallCards.get(toolCall.id);
  if (!entry) {
    const card = document.createElement('div');
    card.className = 'tool-card';

    const top = document.createElement('div');
    top.className = 'tool-card-top';

    const title = document.createElement('div');
    title.className = 'tool-title';

    const seqEl = document.createElement('span');
    seqEl.className = 'tool-seq';

    const nameEl = document.createElement('span');
    nameEl.className = 'tool-name';

    const guardrailEl = document.createElement('span');
    guardrailEl.className = 'guardrail-pill';
    guardrailEl.hidden = true;

    title.append(seqEl, nameEl, guardrailEl);

    const meta = document.createElement('div');
    meta.className = 'tool-meta';

    const durationEl = document.createElement('span');
    const statusEl = document.createElement('span');
    statusEl.className = 'tool-status';
    meta.append(durationEl, statusEl);

    top.append(title, meta);

    const argsEl = document.createElement('pre');
    argsEl.className = 'tool-args';

    const resultEl = document.createElement('pre');
    resultEl.className = 'tool-result';
    resultEl.hidden = true;

    card.append(top, argsEl, resultEl);
    toolCallsList.appendChild(card);

    entry = { card, seqEl, nameEl, guardrailEl, durationEl, statusEl, argsEl, resultEl };
    toolCallCards.set(toolCall.id, entry);
  }

  entry.card.dataset.status = toolCall.status;
  entry.seqEl.textContent = `#${toolCall.seq}`;
  entry.nameEl.textContent = toolCall.tool;
  entry.nameEl.dataset.action = actionKind(toolCall.tool);

  if (toolCall.guardrail) {
    entry.guardrailEl.hidden = false;
    if (toolCall.guardrail.kind === 'blocked') {
      entry.guardrailEl.className = 'guardrail-pill blocked';
      entry.guardrailEl.textContent = 'Guardrail Blocked';
    } else if (toolCall.guardrail.kind === 'redacted') {
      entry.guardrailEl.className = 'guardrail-pill';
      entry.guardrailEl.textContent = 'Confidential · Redacted';
    }
  }

  entry.statusEl.textContent = toolCall.status;
  entry.statusEl.className = `tool-status ${toolCall.status}`;
  entry.durationEl.textContent = toolCall.durationMs !== null && toolCall.durationMs !== undefined ? `${toolCall.durationMs}ms` : '';

  entry.argsEl.textContent =
    toolCall.arguments && Object.keys(toolCall.arguments).length > 0
      ? JSON.stringify(toolCall.arguments)
      : '{}';

  if (toolCall.error) {
    entry.resultEl.hidden = false;
    entry.resultEl.className = 'tool-result error';
    entry.resultEl.textContent = toolCall.error;
  } else if (toolCall.result !== null && toolCall.result !== undefined) {
    entry.resultEl.hidden = false;
    entry.resultEl.className = 'tool-result';
    entry.resultEl.textContent = summarizeResult(toolCall.tool, toolCall.result);
  }

  toolCountPill.textContent = `${toolCallCards.size} call${toolCallCards.size === 1 ? '' : 's'}`;
  toolCallsList.scrollTop = toolCallsList.scrollHeight;
}

function renderTree(tree) {
  folderTree.innerHTML = '';
  folderTree.className = 'folder-tree';

  if (!tree || (!tree.folders.length && !tree.rootFiles.length)) {
    folderTree.className = 'folder-tree empty-state';
    folderTree.textContent = 'Directory is empty.';
    return;
  }

  for (const folder of tree.folders) {
    const box = document.createElement('div');
    box.className = 'tree-folder';

    const title = document.createElement('div');
    title.className = 'tree-folder-name';
    title.textContent = `${folder.name}/ (${folder.files.length})`;

    const list = document.createElement('ul');
    list.className = 'tree-files';
    for (const file of folder.files) {
      const li = document.createElement('li');
      li.textContent = file.isDirectory ? `${file.name}/` : file.name;
      list.appendChild(li);
    }

    box.append(title, list);
    folderTree.appendChild(box);
  }

  if (tree.rootFiles.length > 0) {
    const box = document.createElement('div');
    box.className = 'tree-folder';
    const title = document.createElement('div');
    title.className = 'tree-folder-name';
    title.textContent = `Root files remaining (${tree.rootFiles.length})`;
    const list = document.createElement('ul');
    list.className = 'tree-files';
    for (const name of tree.rootFiles) {
      const li = document.createElement('li');
      li.textContent = name;
      list.appendChild(li);
    }
    box.append(title, list);
    folderTree.appendChild(box);
  }
}

function updateProviderUI() {
  if (!configData) return;
  const provider = configData.providers.find((p) => p.id === providerSelect.value);
  if (!provider) return;

  if (!modelInput.dataset.userEdited) {
    modelInput.value = provider.id === configData.defaultProvider ? configData.defaultModel : provider.defaultModel;
  }

  if (!provider.requiresKey) {
    apikeyField.hidden = true;
    envKeyHint.textContent = '(no API key required)';
  } else {
    apikeyField.hidden = false;
    envKeyHint.textContent = provider.hasEnvKey ? '(env key detected on server)' : '(no env key detected — enter key)';
    if (!provider.hasEnvKey && !apikeyInput.value) {
      modelSettings.open = true;
    }
  }

  modelSummaryPill.textContent = `${provider.label} · ${modelInput.value || provider.defaultModel}`;
}

async function inspectCurrentDirectory() {
  const dir = dirInput.value.trim() || 'Downloads/';
  try {
    const res = await fetch(`/api/inspect?dir=${encodeURIComponent(dir)}`);
    const data = await res.json();
    if (!data.ok) {
      inspectStatus.className = 'inspect-status error';
      inspectStatus.textContent = data.error || 'Invalid directory';
      return;
    }
    inspectStatus.className = 'inspect-status ok';
    inspectStatus.textContent = `${data.resolvedPath} — ${data.totalFiles} file(s) (${data.nestedFiles} nested), ${data.subdirs} subdirectory(ies)`;
  } catch (err) {
    inspectStatus.className = 'inspect-status error';
    inspectStatus.textContent = `Could not inspect directory: ${err.message}`;
  }
}

async function init() {
  const res = await fetch('/api/config');
  configData = await res.json();

  dirInput.value = configData.defaultDirectory || 'Downloads/';
  providerSelect.innerHTML = '';
  for (const p of configData.providers) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.hasEnvKey ? `${p.label} (env key ready)` : p.label;
    providerSelect.appendChild(opt);
  }
  providerSelect.value = configData.defaultProvider;
  modelInput.value = configData.defaultModel;
  updateProviderUI();
  await inspectCurrentDirectory();
}

dirInput.addEventListener('input', () => {
  clearTimeout(inspectTimer);
  inspectTimer = setTimeout(inspectCurrentDirectory, 250);
});

providerSelect.addEventListener('change', () => {
  delete modelInput.dataset.userEdited;
  updateProviderUI();
});

modelInput.addEventListener('input', () => {
  modelInput.dataset.userEdited = '1';
  updateProviderUI();
});

sampleBtn.addEventListener('click', async () => {
  showError('');
  sampleBtn.disabled = true;
  try {
    const res = await fetch('/api/sample', { method: 'POST' });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'Failed to create sample folder');
    dirInput.value = data.path;
    await inspectCurrentDirectory();
  } catch (err) {
    showError(err.message);
  } finally {
    sampleBtn.disabled = false;
  }
});

stopBtn.addEventListener('click', async () => {
  if (!activeJobId) return;
  stopBtn.disabled = true;
  statusMessage.textContent = 'Cancelling...';
  await fetch(`/api/organize/${encodeURIComponent(activeJobId)}/cancel`, { method: 'POST' }).catch(() => {});
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (activeEventSource) {
    activeEventSource.close();
    activeEventSource = null;
  }

  resetRunUI();
  setRunningState(true);

  try {
    const payload = {
      directory: dirInput.value.trim() || 'Downloads/',
      providerId: providerSelect.value,
      modelId: modelInput.value.trim(),
      apiKey: apikeyInput.value,
    };

    const res = await fetch('/api/organize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Failed to start organize job');
    }

    activeJobId = data.jobId;
    const es = new EventSource(`/api/organize/${encodeURIComponent(data.jobId)}/events`);
    activeEventSource = es;

    es.onmessage = (msg) => {
      const evt = JSON.parse(msg.data);
      switch (evt.type) {
        case 'phase':
          statusMessage.textContent = evt.message || evt.phase;
          if (evt.phase === 'flatten') {
            stepFlatten.dataset.state = 'active';
          } else if (
            evt.phase === 'organizing' ||
            evt.phase === 'verifying' ||
            evt.phase === 'awaiting_approval' ||
            evt.phase === 'awaiting_question'
          ) {
            stepFlatten.dataset.state = 'done';
            stepAgent.dataset.state = 'active';
          } else if (evt.phase === 'completed') {
            stepFlatten.dataset.state = 'done';
            stepAgent.dataset.state = 'done';
            stepDone.dataset.state = 'done';
          }
          break;

        case 'question_required':
          addQuestionCard(evt);
          break;

        case 'question_resolved':
          resolveQuestionCard(evt);
          break;

        case 'memory_event':
          handleMemoryEvent(evt);
          break;

        case 'approval_required':
          addApprovalCard(evt);
          break;

        case 'approval_resolved':
          resolveApprovalCard(evt);
          break;

        case 'flatten_move': {
          flattenLog.hidden = false;
          const li = document.createElement('li');
          li.textContent = `move ${evt.from} -> ${evt.to}`;
          flattenLog.appendChild(li);
          break;
        }

        case 'flatten_rmdir': {
          flattenLog.hidden = false;
          const li = document.createElement('li');
          li.textContent = `rmdir ${evt.path}/`;
          flattenLog.appendChild(li);
          break;
        }

        case 'flatten_complete':
          stepFlatten.dataset.state = 'done';
          flattenSummary.className = 'flatten-summary';
          flattenSummary.textContent = `Moved ${evt.movedCount} nested file(s) to root, removed ${evt.removedDirsCount} empty subdirectory(ies). ${evt.rootFileCount} file(s) ready at root.`;
          break;

        case 'tool_call':
          upsertToolCard(evt.toolCall);
          break;

        case 'assistant_text':
          if (evt.text) {
            assistantText.className = 'assistant-text';
            assistantText.textContent = evt.text;
          }
          break;

        case 'usage':
          totalInputTokens += evt.inputTokens || 0;
          totalOutputTokens += evt.outputTokens || 0;
          usagePill.hidden = false;
          usagePill.textContent = `${totalInputTokens + totalOutputTokens} tokens`;
          break;

        case 'model_activity':
          statusMessage.textContent = `Waiting on model (${Math.round((evt.elapsedMs || 0) / 1000)}s)...`;
          break;

        case 'done':
          if (evt.status === 'completed') {
            stepFlatten.dataset.state = 'done';
            stepAgent.dataset.state = 'done';
            stepDone.dataset.state = 'done';
            statusMessage.textContent = 'Done — all files organized into subdirectories.';
          } else {
            stepAgent.dataset.state = 'error';
            statusMessage.textContent = `Ended with status: ${evt.status}`;
          }
          renderTree(evt.tree);
          es.close();
          activeEventSource = null;
          activeJobId = null;
          setRunningState(false);
          void inspectCurrentDirectory();
          break;

        case 'error':
          showError(evt.message || 'Organize failed');
          if (stepAgent.dataset.state === 'active') stepAgent.dataset.state = 'error';
          else stepFlatten.dataset.state = 'error';
          statusMessage.textContent = 'Error during organization.';
          es.close();
          activeEventSource = null;
          activeJobId = null;
          setRunningState(false);
          void inspectCurrentDirectory();
          break;
      }
    };

    es.onerror = () => {
      if (activeEventSource) {
        activeEventSource.close();
        activeEventSource = null;
        activeJobId = null;
        setRunningState(false);
      }
    };
  } catch (err) {
    showError(err.message);
    statusMessage.textContent = 'Failed to start.';
    setRunningState(false);
  }
});

init().catch((err) => showError(`Initialization failed: ${err.message}`));
