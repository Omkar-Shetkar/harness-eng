import { guard, hook } from '@openworkerai/harness-sdk';

export function getBasename(filePath) {
  if (typeof filePath !== 'string') return '';
  const parts = filePath.split(/[/\\]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

/**
 * Guardrail filename check: reject .env (including flattened duplicates like ".env (1)")
 * and any file ending in .key.
 */
export function isRestrictedSecretFilename(filePath) {
  const base = getBasename(filePath);
  if (!base) return false;
  return base === '.env' || /^\.env \(\d+\)$/.test(base) || base.toLowerCase().endsWith('.key');
}

/**
 * True when a destination path targets the Confidential subfolder.
 */
export function isConfidentialDestination(destPath) {
  if (typeof destPath !== 'string') return false;
  const normalized = destPath.replace(/\\/g, '/').replace(/^\.\//, '');
  return /^confidential(?:\/|$)/i.test(normalized);
}

/**
 * Rust-compatible regular expressions (no lookahead/lookbehind) for API key detection.
 */
export const API_KEY_REGEX_RULES = [
  {
    name: 'anthropic-api-key',
    pattern: /sk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{20,}/g,
  },
  {
    name: 'openai-api-key',
    pattern: /sk-(?:(?:proj|svcacct|admin)-)?[A-Za-z0-9_-]{20,}/g,
  },
  {
    name: 'google-api-key',
    pattern: /AIza[0-9A-Za-z_-]{30,}/g,
  },
  {
    name: 'aws-access-key',
    pattern: /(?:AKIA|ASIA)[0-9A-Z]{16}/g,
  },
  {
    name: 'github-token',
    pattern: /(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{22,})/g,
  },
  {
    name: 'stripe-key',
    pattern: /[rs]k_(?:live|test)_[0-9A-Za-z]{20,}/g,
  },
  {
    name: 'slack-token',
    pattern: /xox[baprs]-[0-9A-Za-z-]{10,}/g,
  },
  {
    name: 'huggingface-token',
    pattern: /hf_[A-Za-z0-9]{20,}/g,
  },
  {
    name: 'provider-token',
    pattern: /(?:gsk_[A-Za-z0-9]{20,}|pplx-[A-Za-z0-9]{20,}|r8_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})/g,
  },
  {
    name: 'bearer-token',
    pattern: /Bearer [A-Za-z0-9_.\-=]{20,}/g,
  },
  {
    name: 'labeled-secret-unquoted',
    pattern: /(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\s*[:=]\s*[A-Za-z0-9_.\-/+]{16,}/gi,
  },
  {
    name: 'labeled-secret-quoted',
    pattern: /(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\s*[:=]\s*\\?["'][A-Za-z0-9_.\-/+]{12,}\\?["']/gi,
  },
];

const UNQUOTED_LABELED_RE =
  /(api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)(\s*[:=]\s*)([A-Za-z0-9_.\-/+]{16,})/gi;
const QUOTED_LABELED_RE =
  /\b(api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)(\s*[:=]\s*["'])([A-Za-z0-9_.\-/+]{12,})(["'])/gi;

export const REDACTION_PLACEHOLDER = '[REDACTED_API_KEY]';

function redactUtf8Matches(text, matches, replacement) {
  if (!matches || matches.length === 0) return text;
  const buf = Buffer.from(text, 'utf8');
  const sorted = [...matches].sort((a, b) => a.start - b.start || a.end - b.end);
  const parts = [];
  const repBuf = Buffer.from(replacement, 'utf8');
  let offset = 0;

  for (const m of sorted) {
    if (m.start < offset || m.end < m.start || m.end > buf.length) continue;
    parts.push(buf.subarray(offset, m.start));
    parts.push(repBuf);
    offset = m.end;
  }
  parts.push(buf.subarray(offset));
  return Buffer.concat(parts).toString('utf8');
}

/**
 * Check and redact API keys in plain text while preserving structure/labels.
 */
export function scanAndRedactApiKeys(text) {
  if (typeof text !== 'string' || !text) {
    return { redactedText: text, detectedRules: [], hasSecrets: false };
  }
  let output = text;
  const detected = new Set();

  for (const { name, pattern } of API_KEY_REGEX_RULES) {
    if (name === 'labeled-secret-unquoted' || name === 'labeled-secret-quoted') continue;
    const re = new RegExp(pattern.source, pattern.flags);
    if (re.test(output)) {
      detected.add(name);
      output = output.replace(new RegExp(pattern.source, pattern.flags), REDACTION_PLACEHOLDER);
    }
  }

  const unquotedRe = new RegExp(UNQUOTED_LABELED_RE.source, UNQUOTED_LABELED_RE.flags);
  if (unquotedRe.test(output)) {
    detected.add('labeled-secret-unquoted');
    output = output.replace(
      new RegExp(UNQUOTED_LABELED_RE.source, UNQUOTED_LABELED_RE.flags),
      `$1$2${REDACTION_PLACEHOLDER}`,
    );
  }

  const quotedRe = new RegExp(QUOTED_LABELED_RE.source, QUOTED_LABELED_RE.flags);
  if (quotedRe.test(output)) {
    detected.add('labeled-secret-quoted');
    output = output.replace(
      new RegExp(QUOTED_LABELED_RE.source, QUOTED_LABELED_RE.flags),
      `$1$2${REDACTION_PLACEHOLDER}$4`,
    );
  }

  return {
    redactedText: output,
    detectedRules: [...detected],
    hasSecrets: detected.size > 0,
  };
}

/**
 * Build OpenWorker SafetyOptions (guardrails + hooks) once per Harness.
 * Per-session state is resolved dynamically via getSessionState(sessionId)
 * so safety handler references remain stable across multiple runs.
 */
export function createOrganizerSafety({ getSessionState }) {
  const blockedCallsEmitted = new Set();
  const redactedCallsEmitted = new Set();
  const rulesByCallId = new Map();

  const applyConfidentialRedaction = (ctx, ruleName) => {
    const state = getSessionState(ctx.sessionId);
    let accumulated = rulesByCallId.get(ctx.callId);
    if (!accumulated) {
      accumulated = new Set();
      rulesByCallId.set(ctx.callId, accumulated);
    }
    accumulated.add(ruleName);

    let envelope;
    try {
      envelope = JSON.parse(ctx.text);
    } catch {
      return redactUtf8Matches(ctx.text, ctx.matches, REDACTION_PLACEHOLDER);
    }

    const structured = envelope?.structuredContent;
    if (!structured || typeof structured !== 'object') {
      return redactUtf8Matches(ctx.text, ctx.matches, REDACTION_PLACEHOLDER);
    }

    if (typeof structured.text === 'string') {
      const scanned = scanAndRedactApiKeys(structured.text);
      structured.text = scanned.redactedText;
      for (const r of scanned.detectedRules) accumulated.add(r);
    }

    const rules = [...accumulated];
    const filePath = typeof structured.path === 'string' ? structured.path : ctx.arguments?.path;
    const reason = `API key detected and redacted (${rules.join(', ')})`;

    if (state && typeof filePath === 'string' && filePath) {
      state.confidentialFiles.set(filePath, reason);
    }

    structured.confidential = true;
    structured.redactedApiKeys = true;
    structured.detectedSecretPatterns = rules;
    structured.confidentialNotice =
      'CONFIDENTIAL: API key(s) were detected and redacted before model inspection. Move this file into the "Confidential" subfolder (create it if needed; moving into Confidential requires user approval).';

    if (Array.isArray(envelope.content) && envelope.content[0]?.type === 'text') {
      envelope.content[0].text = JSON.stringify(structured);
    }

    if (state && ctx.callId && !redactedCallsEmitted.has(ctx.callId)) {
      redactedCallsEmitted.add(ctx.callId);
      state.onGuardrailRedacted?.({
        sessionId: ctx.sessionId,
        turnId: ctx.turnId ?? '',
        callId: ctx.callId,
        path: filePath,
        rules,
        reason,
      });
    }

    return JSON.stringify(envelope);
  };

  const toolResultRules = API_KEY_REGEX_RULES.map(({ name, pattern }) =>
    guard.regex({
      name,
      pattern,
      action: (ctx) => applyConfidentialRedaction(ctx, name),
    }),
  );

  const hooks = [
    hook.beforeTool({
      name: 'block-restricted-secret-files',
      tools: ['files.read_file'],
      run(ctx) {
        const targetPath = typeof ctx.arguments?.path === 'string' ? ctx.arguments.path : '';
        if (!isRestrictedSecretFilename(targetPath)) {
          return { action: 'allow' };
        }
        const state = getSessionState(ctx.sessionId);
        const reason = 'Restricted credential filename (.env or .key)';
        if (state) {
          state.confidentialFiles.set(targetPath, reason);
        }
        if (state && ctx.callId && !blockedCallsEmitted.has(ctx.callId)) {
          blockedCallsEmitted.add(ctx.callId);
          state.onGuardrailBlocked?.({
            sessionId: ctx.sessionId,
            turnId: ctx.turnId ?? '',
            callId: ctx.callId,
            tool: 'files.read_file',
            arguments: ctx.arguments ?? { path: targetPath },
            reason,
          });
        }
        return {
          action: 'block',
          code: 'CONFIDENTIAL_FILE_READ_BLOCKED',
          feedbackToModel: `Blocked by guardrail: "${targetPath}" is a .env or .key file and cannot be read. Flag it as confidential and move it into the "Confidential" subfolder (create "Confidential" first if needed; moving into Confidential requires user approval).`,
        };
      },
    }),

    hook.beforeTool({
      name: 'enforce-confidential-destination',
      tools: ['files.move_file'],
      run(ctx) {
        const state = getSessionState(ctx.sessionId);
        const from = typeof ctx.arguments?.from === 'string' ? ctx.arguments.from : '';
        const to = typeof ctx.arguments?.to === 'string' ? ctx.arguments.to : '';
        if (state && from && state.confidentialFiles.has(from) && !isConfidentialDestination(to)) {
          return {
            action: 'block',
            code: 'CONFIDENTIAL_DESTINATION_REQUIRED',
            feedbackToModel: `Blocked by guardrail: "${from}" is flagged as confidential and must be moved into the "Confidential" subfolder (for example "Confidential/${getBasename(from)}"), not "${to}".`,
          };
        }
        return { action: 'allow' };
      },
    }),
  ];

  return {
    guardrails: {
      toolResults: [
        {
          tools: ['files.read_file'],
          rules: toolResultRules,
        },
      ],
    },
    hooks,
  };
}
