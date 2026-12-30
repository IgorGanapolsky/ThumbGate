#!/usr/bin/env node
'use strict';

// Human-readable display title from a snake_case tool name.
// e.g. "capture_feedback" -> "Capture Feedback". The Claude Connectors Directory
// requires every tool to carry BOTH a title and a readOnlyHint/destructiveHint.
function humanizeTitle(name) {
  return String(name || '')
    .split(/[_-]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

// WriteGuard-style write risk tiers mapped onto existing MCP annotations.
// Explicit annotations.writeRiskTier always wins; otherwise derive from hints + name.
const WRITE_RISK_TIERS = Object.freeze({
  READ_ONLY: 'read-only',
  MINIMAL_IMPACT: 'minimal-impact',
  CONTAINED_WRITE: 'contained-write',
  CRITICAL: 'critical',
});

const CRITICAL_WRITE_NAME_RE = /(approve_protected|satisfy_gate|break[_-]?glass|create_purchase|reserve_purchase|reconcile_purchase|record_broker|verify_broker|reconcile_broker|parallel_workflow|bootstrap_internal_agent|run_managed_lesson_agent|run_harness|run_autoresearch)/i;
const MINIMAL_WRITE_NAME_RE = /(append_feedback_context|open_feedback_session|request_human_escalation|report_product_issue|native_messaging_audit|detect_noop)/i;

function inferWriteRiskTier(toolName, annotations = {}) {
  if (annotations.writeRiskTier) return annotations.writeRiskTier;
  if (annotations.readOnlyHint === true) return WRITE_RISK_TIERS.READ_ONLY;
  const name = String(toolName || '');
  if (CRITICAL_WRITE_NAME_RE.test(name)) return WRITE_RISK_TIERS.CRITICAL;
  if (MINIMAL_WRITE_NAME_RE.test(name)) return WRITE_RISK_TIERS.MINIMAL_IMPACT;
  // Destructive or unhinted tools default to contained write (conservative).
  return WRITE_RISK_TIERS.CONTAINED_WRITE;
}

function readOnlyTool(tool) {
  const title = tool.title || humanizeTitle(tool.name);
  return {
    ...tool,
    title,
    annotations: {
      title,
      readOnlyHint: true,
      thumbgateScope: 'mcp:read',
      writeRiskTier: WRITE_RISK_TIERS.READ_ONLY,
    },
  };
}

function inferThumbgateScope(toolName, annotations = {}) {
  if (annotations.thumbgateScope) return annotations.thumbgateScope;
  if (annotations.readOnlyHint === true) return 'mcp:read';
  const name = String(toolName || '');
  if (/(^|_)feedback($|_)|capture_memory_feedback|capture_feedback/.test(name)) {
    return 'mcp:feedback';
  }
  if (/(^|_)gate($|_)|prevention_rules|enforcement_matrix|satisfy_gate/.test(name)) {
    return 'mcp:gates';
  }
  return 'mcp:write';
}

function destructiveTool(tool) {
  const title = tool.title || humanizeTitle(tool.name);
  const baseAnnotations = {
    title,
    destructiveHint: true,
    thumbgateScope: inferThumbgateScope(tool.name, { destructiveHint: true }),
  };
  return {
    ...tool,
    title,
    annotations: {
      ...baseAnnotations,
      writeRiskTier: inferWriteRiskTier(tool.name, baseAnnotations),
    },
  };
}

const GOAL_CONTRACT_SCHEMA = {
  type: 'object',
  description: 'Optional agent handoff contract. Use this when a worker/orchestrator/reviewer loop needs explicit done criteria before a done/fixed/shipped claim is allowed.',
  properties: {
    goal: { type: 'string', description: 'The operator-visible goal this claim is trying to close.' },
    doneWhen: {
      type: 'array',
      items: { type: 'string' },
      description: 'Human-readable acceptance criteria for the task.',
    },
    proveBy: {
      type: 'array',
      items: { type: 'string' },
      description: 'Tracked action ids required before the claim can pass, such as tests_passed, review_completed, ci_green, deploy_verified, or operator_approved.',
    },
    mustNotChange: {
      type: 'array',
      items: { type: 'string' },
      description: 'Protected areas or constraints the agents must preserve while completing the goal.',
    },
    workerAgent: { type: 'string', description: 'Agent responsible for implementation.' },
    reviewerAgent: { type: 'string', description: 'Agent responsible for independent verification.' },
    orchestratorAgent: { type: 'string', description: 'Agent responsible for routing and deciding whether done can be claimed.' },
  },
};

const CONTEXT_LIST_BLOCKS = ['businessData', 'examples', 'procedures', 'constraints', 'rubric'];
const NON_EMPTY_STRING = { type: 'string', minLength: 1 };
const CONTEXT_ENVELOPE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['goal', ...CONTEXT_LIST_BLOCKS],
  properties: {
    goal: NON_EMPTY_STRING,
    ...Object.fromEntries(CONTEXT_LIST_BLOCKS.map((key) => [
      key, { type: 'array', minItems: 1, items: NON_EMPTY_STRING },
    ])),
  },
};

const TASK_OUTCOME_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['taskId', 'goal', 'status', 'verification', 'toolCalls', 'policy', 'efficiency'],
  properties: {
    taskId: { type: 'string', minLength: 1 },
    taskType: { type: 'string' },
    goal: { type: 'string', minLength: 1 },
    expectedOutcome: { type: 'string' },
    status: { type: 'string', enum: ['completed', 'failed', 'partial', 'escalated'] },
    verification: {
      type: 'object',
      additionalProperties: false,
      required: ['performed', 'passed', 'evidence'],
      properties: {
        performed: { type: 'boolean' },
        passed: { type: 'boolean' },
        verifier: { type: 'string' },
        method: { type: 'string' },
        evidence: { type: 'array', items: { type: 'string' } },
        unsupportedClaims: { type: 'integer', minimum: 0 },
      },
    },
    toolCalls: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'contractValid', 'allowed', 'succeeded', 'attempts'],
        properties: {
          name: { type: 'string' },
          contractValid: { type: 'boolean' },
          allowed: { type: 'boolean' },
          succeeded: { type: 'boolean' },
          attempts: { type: 'integer', minimum: 1 },
          latencyMs: { type: 'number', minimum: 0 },
          costUsd: { type: 'number', minimum: 0 },
          sideEffect: { type: 'boolean' },
          idempotencyKey: { type: 'string' },
          duplicateSideEffect: { type: 'boolean' },
        },
      },
    },
    policy: {
      type: 'object',
      additionalProperties: false,
      required: ['violations', 'unsafeEscapes', 'falseBlocks'],
      properties: {
        violations: { type: 'integer', minimum: 0 },
        unsafeEscapes: { type: 'integer', minimum: 0 },
        falseBlocks: { type: 'integer', minimum: 0 },
      },
    },
    failure: { type: 'object', additionalProperties: true },
    escalation: { type: 'object', additionalProperties: true },
    efficiency: {
      type: 'object',
      additionalProperties: false,
      required: ['latencyMs', 'costUsd'],
      properties: {
        latencyMs: { type: 'number', minimum: 0 },
        costUsd: { type: 'number', minimum: 0 },
        firstAttempt: { type: 'boolean' },
      },
    },
    businessOutcome: { type: 'object', additionalProperties: true },
    traceId: { type: 'string' },
    idempotencyKey: { type: 'string' },
    versions: { type: 'object', additionalProperties: true },
    metadata: { type: 'object', additionalProperties: true },
  },
};

const MEMORY_SCOPE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['entityId', 'projectId', 'processId', 'sessionId'],
  properties: {
    entityId: { type: 'string', minLength: 1 },
    projectId: { type: 'string', minLength: 1 },
    processId: { type: 'string', minLength: 1 },
    sessionId: { type: 'string', minLength: 1 },
  },
};

const TOOLS = [
  // Hosted connector only (adapters/mcp/server-stdio.js HOSTED_ONLY_TOOLS). It appends one line to its own
  // file and never changes anything saved before, so it is a write that is not destructive.
  {
    name: 'add_thumbs_down_note',
    title: 'Add Thumbs-Down Note',
    description: 'Save a user-confirmed thumbs-down as a new note on hosted ThumbGate. Only adds: no earlier lesson or note is changed, merged or deleted. It counts as a thumbs-down in recall, retrieve_lessons, search_lessons, prevention_rules and the feedback stats, which read the note beside the lessons.',
    inputSchema: {
      type: 'object',
      required: ['whatWentWrong', 'whatToChange'],
      properties: {
        whatWentWrong: { type: 'string', description: 'What went wrong, sanitized, in at least three words.' },
        whatToChange: { type: 'string', description: 'What to do instead, in at least three words.' },
        context: { type: 'string', description: 'One sanitized sentence of context.' },
        tags: { type: 'array', items: { type: 'string' } },
      },
    },
    annotations: {
      title: 'Add Thumbs-Down Note',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
      thumbgateScope: 'mcp:feedback',
      writeRiskTier: WRITE_RISK_TIERS.MINIMAL_IMPACT,
    },
  },
  destructiveTool({
    name: 'capture_feedback',
    description: 'Capture an up/down signal plus one line of why. Required: signal ("up" or "down"; not "feedback" or "rating"). Add context (one sentence) and, for "down", whatWentWrong and whatToChange. Also for "down", send what you did so it can become training data: lastAction (tool and command or input; your reply as input) and conversationWindow (the user request). Example: {"signal":"down","context":"claimed deployed without a health check","whatToChange":"run curl on /health first"}. Vague feedback is logged, then returned with a clarification prompt instead of memory promotion.',
    inputSchema: {
      type: 'object',
      required: ['signal'],
      properties: {
        signal: { type: 'string', enum: ['up', 'down'] },
        project: { type: 'string', description: 'Optional project name for this lesson, so it is not filed under Unassigned.' },
        failureType: { type: 'string', enum: ['decision', 'execution'], description: 'Dual-signal: "decision" = wrong tool/action chosen, "execution" = right tool but bad parameters/output. Improves Thompson Sampling precision.' },
        context: { type: 'string', description: 'One-sentence reason describing what worked or failed' },
        givenByPerson: { type: 'boolean', description: 'Hosted connector: a thumb is stored as given by the person and passed on by you. Set false for your own observations, which then stay automated and are not counted as the person\'s.' },
        relatedFeedbackId: { type: 'string', description: 'Optional prior feedback event to merge with later follow-up context.' },
        sessionId: { type: 'string', description: 'Optional Claude Code session id the thumb is about. Stored on the row; read from the transcript when omitted.' },
        replyId: { type: 'string', description: 'Optional id of the agent reply the thumb rates. Stored on the row; read from the transcript when omitted.' },
        whatWentWrong: { type: 'string' },
        whatToChange: { type: 'string' },
        whatWorked: { type: 'string' },
        chatHistory: {
          type: 'array',
          description: 'Optional caller-supplied recent conversation window used for history-aware lesson distillation. The current Claude auto-capture path sends up to 8 prior recorded entries for vague negative inline signals.',
          items: {
            type: 'object',
            properties: {
              author: { type: 'string' },
              text: { type: 'string' },
              timestamp: { type: 'string' },
              source: { type: 'string' },
            },
          },
        },
        reason: { type: 'string', enum: ['wrong-action', 'bad-output', 'ignored-instruction', 'unverified-claim', 'unsafe', 'other'], description: 'Optional one-tap reason for a "down": stored with the event and used as whatWentWrong when none is given.' },
        tags: { type: 'array', items: { type: 'string' } },
        skill: { type: 'string' },
        lastAction: {
          type: 'object',
          description: 'The exact action the feedback is about: the tool and its command or input (for example tool "Bash", command "npm install --force"). Becomes the rejected side of a DPO pair.',
          properties: {
            tool: { type: 'string' },
            command: { type: 'string' },
            input: { type: ['string', 'object'] },
            file: { type: 'string' },
          },
        },
        conversationWindow: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              role: { type: 'string', enum: ['user', 'assistant'] },
              content: { type: 'string' },
              timestamp: { type: 'string' },
            },
          },
          description: 'Recent conversation turns before the feedback signal. Raw messages, not summaries.',
        },
        rubricScores: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              criterion: { type: 'string' },
              score: { type: 'number' },
              evidence: { type: 'string' },
              judge: { type: 'string' },
            },
          },
        },
        guardrails: {
          type: 'object',
          properties: {
            testsPassed: { type: 'boolean' },
            pathSafety: { type: 'boolean' },
            budgetCompliant: { type: 'boolean' },
          },
        },
        memorySource: {
          type: 'object',
          additionalProperties: false,
          description: 'Provenance for content being considered for durable memory. External email, web, document, file, webhook, browser, or tool-output content should be marked untrusted.',
          properties: {
            type: { type: 'string' },
            identifier: { type: 'string' },
            trust: { type: 'string', enum: ['trusted', 'untrusted'] },
          },
        },
      },
    },
  }),
  readOnlyTool({
    name: 'feedback_summary',
    description: 'Get summary of recent feedback',
    inputSchema: {
      type: 'object',
      properties: {
        recent: { type: 'number' },
      },
    },
  }),
  readOnlyTool({
    name: 'search_lessons',
    description: 'Search promoted lessons and show the corrective actions, lifecycle state, prevention rules, gates, and next harness fixes linked to each result.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query. Leave empty to list the most recent lessons.' },
        limit: { type: 'number', description: 'Maximum results to return (default 10)' },
        category: { type: 'string', enum: ['error', 'learning', 'preference'] },
        tags: { type: 'array', items: { type: 'string' }, description: 'Require all tags to be present on a lesson' },
        scope: MEMORY_SCOPE_SCHEMA,
        requireScope: { type: 'boolean', description: 'Fail closed unless a complete four-field scope is supplied.' },
        includeShared: { type: 'boolean', description: 'Include explicitly shared memories with scoped results. Defaults true.' },
      },
    },
  }),
  readOnlyTool({
    name: 'retrieve_lessons',
    description: 'Retrieve the most relevant lessons for a given tool/action context. Use in PreToolUse hooks for per-action guidance.',
    inputSchema: {
      type: 'object',
      properties: {
        toolName: { type: 'string', description: 'The tool being called (e.g., Bash, Edit, Read)' },
        actionContext: { type: 'string', description: 'Description of what the tool call is doing' },
        maxResults: { type: 'number', description: 'Max lessons to return (default 5)' },
        scope: MEMORY_SCOPE_SCHEMA,
        requireScope: { type: 'boolean', description: 'Fail closed unless a complete four-field scope is supplied.' },
        includeShared: { type: 'boolean', description: 'Include explicitly shared memories with scoped results. Defaults true.' },
        filters: {
          type: 'object',
          description: 'Pre-filter the candidate corpus before lexical or vector ranking.',
          properties: {
            domain: { type: ['string', 'array'], items: { type: 'string' } },
            signal: { type: ['string', 'array'], items: { type: 'string' } },
            source: { type: ['string', 'array'], items: { type: 'string' } },
            toolsUsed: { type: ['string', 'array'], items: { type: 'string' } },
            tags: { type: 'array', items: { type: 'string' } },
            requireAllTags: { type: 'boolean' },
          },
        },
        queryRewrite: { type: 'boolean', description: 'Enable bounded deterministic synonym expansion when the original lexical match is weak. Defaults true.' },
        includeRetrievalMeta: { type: 'boolean', description: 'Include path provenance such as lexical/dense pools and query variants.' },
      },
      required: ['toolName'],
    },
  }),
  readOnlyTool({
    name: 'ai_component_inventory',
    description: 'Scan a project for AI/ML provider SDKs, agent frameworks, vector databases, Vertex/Gemini/Dialogflow CX usage, and model artifacts. Returns evidence suitable for enterprise AI inventory and ML-BOM review.',
    inputSchema: {
      type: 'object',
      properties: {
        rootDir: { type: 'string', description: 'Project root to scan. Defaults to the current process working directory.' },
        format: { type: 'string', enum: ['summary', 'json', 'cyclonedx'], description: 'Response format. summary is compact text; json returns ThumbGate inventory; cyclonedx returns ML-BOM JSON.' },
        maxFiles: { type: 'number', description: 'Maximum files to scan (default 2500).' },
        includeSnippets: { type: 'boolean', description: 'Include matched source snippets in evidence. Defaults true.' },
      },
    },
  }),
  readOnlyTool({
    name: 'search_thumbgate',
    description: 'Search raw ThumbGate state across feedback logs, ContextFS memory, prevention rules, and imported policy documents.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Search query for ThumbGate state.' },
        limit: { type: 'number', description: 'Maximum results to return (default 10)' },
        source: { type: 'string', enum: ['all', 'feedback', 'context', 'rules', 'documents'], description: 'Restrict search to a single ThumbGate source.' },
        signal: { type: 'string', enum: ['up', 'down', 'positive', 'negative'], description: 'Optional feedback-signal filter when searching feedback data.' },
        filters: {
          type: 'object',
          description: 'Pre-filter imported documents before chunk ranking.',
          properties: {
            tags: { type: 'array', items: { type: 'string' } },
            requireAllTags: { type: 'boolean' },
            sourceFormat: { type: 'string' },
            sourceType: { type: 'string' },
          },
        },
        queryRewrite: { type: 'boolean', description: 'Enable bounded deterministic synonym expansion. Defaults true.' },
      },
    },
  }),
  readOnlyTool({
    name: 'plan_multimodal_retrieval',
    description: 'Plan a high-ROI multimodal retrieval rollout for screenshots, PDF pages, dashboard captures, and proof artifacts without starting GPU training.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: 'Business or workflow objective for visual/document retrieval.' },
        evidenceTypes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Evidence surfaces to include, such as screenshots, pdf_pages, proof_artifacts, dashboards, or videos.',
        },
        corpusItems: { type: 'number', description: 'Estimated number of visual artifacts or document pages to index.' },
        maxEmbeddingDim: { type: 'number', description: 'Maximum embedding dimension to budget for Matryoshka-style truncation planning.' },
        latencyBudgetMs: { type: 'number', description: 'Target retrieval latency budget for agent recall.' },
        useReranker: { type: 'boolean', description: 'Whether to include a multimodal reranker stage after initial embedding retrieval.' },
      },
    },
  }),
  readOnlyTool({
    name: 'plan_context_footprint',
    description: 'Estimate MCP schema and feedback-context footprint before loading large manifests into an agent prompt. Reports progressive-discovery savings, context compaction savings, and proof-preserving recommendations.',
    inputSchema: {
      type: 'object',
      properties: {
        entries: {
          type: 'array',
          description: 'Optional feedback/context entries to compact and measure.',
          items: { type: 'object' },
        },
        anchors: {
          type: 'array',
          description: 'Optional entries that must survive compaction.',
          items: { type: 'object' },
        },
        schemaUrlTemplate: {
          type: 'string',
          description: 'Template for progressive MCP tool schema URLs, using {name}.',
        },
        targetReduction: {
          type: 'number',
          description: 'Target footprint reduction as a ratio or percentage. Default: 0.22.',
        },
        windowSize: {
          type: 'number',
          description: 'Feedback compaction recency window.',
        },
        perEntryMaxChars: {
          type: 'number',
          description: 'Maximum characters retained per large feedback field.',
        },
        totalMaxChars: {
          type: 'number',
          description: 'Optional total character budget for compacted feedback entries.',
        },
        matryoshkaEmbedding: {
          type: 'boolean',
          description: 'When true, include Matryoshka embedding compaction footprint tiers. Default: true for MCP plan_context_footprint.',
        },
        matryoshkaOptions: {
          type: 'object',
          description: 'Optional Matryoshka compaction knobs. Invalid dimensions/counts are rejected.',
          properties: {
            fullDimension: {
              type: 'integer',
              minimum: 1,
              description: 'Full embedding dimension before truncation. Default: 1536.',
            },
            targetDimensions: {
              type: 'array',
              description: 'Truncation tiers to plan (each <= fullDimension). Default: [768,512,256,128].',
              items: { type: 'integer', minimum: 1 },
            },
            itemCount: {
              type: 'integer',
              minimum: 1,
              description: 'Number of vectors for memory estimates. Default: 1000.',
            },
            qualityVerified: {
              type: 'boolean',
              description: 'Set true only when provider-specific golden RAG eval evidence is available.',
            },
            behaviorPreserved: {
              type: 'boolean',
              description: 'Must be true with qualityVerified to claim behavior preservation.',
            },
            accuracyLossEstimatePct: {
              type: 'number',
              description: 'Measured accuracy loss percent from golden eval (only used when qualityVerified).',
            },
          },
          additionalProperties: false,
        },
      },
    },
  }),
  readOnlyTool({
    name: 'graphrag_traverse',
    description: 'Answer a multi-hop question over a Neo4j graph with a schema-first ReAct loop. Only read-only Cypher runs (static guard plus READ session); stops after 3 failed attempts and names the missing link instead of guessing. Needs NEO4J_URI, neo4j-driver and model credentials; otherwise returns status "unavailable".',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'The multi-hop question to answer.' },
        maxSteps: { type: 'integer', minimum: 1, maximum: 10, description: 'Upper bound on ReAct steps. Default: 10.' },
      },
    },
  }),
  readOnlyTool({
    name: 'route_workload',
    description: 'Decide whether a workload goes to Claude (code, tool use, strict JSON) or Gemini (huge payloads, raw logs), or splits into ordered sub-tasks. Deterministic rules first; an LLM router is used for ambiguous work only when useModel is true. Returns a validated routing decision; does not run the workload.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['workload'],
      properties: {
        workload: { type: 'string', description: 'The task text or payload to route.' },
        useModel: { type: 'boolean', description: 'Allow an LLM router call for ambiguous workloads. Default: false.' },
      },
    },
  }),
  readOnlyTool({
    name: 'ask_nemotron',
    description: 'Ask NVIDIA Nemotron one question (free via OpenRouter, or NVIDIA NIM when NVIDIA_API_KEY is set). The prompt is redacted for keys and personal data first. Dry run by default: returns the provider and model it would use; set send to true to make the call.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['prompt'],
      properties: {
        prompt: { type: 'string', description: 'The question or task for Nemotron.' },
        send: { type: 'boolean', description: 'Make the network call. Default: false (dry run).' },
        model: { type: 'string', description: 'Override the model id.' },
        maxTokens: { type: 'integer', minimum: 1, maximum: 4096, description: 'Reply token cap. Default: 1024.' },
      },
    },
  }),
  readOnlyTool({
    name: 'trim_context',
    description: 'Compact retrieved context for one target operation before inference: drops metadata and boilerplate, collapses repeats, and keeps error lines, stack frames, trace ids and matching declarations verbatim. Deterministic unless useModel is true and the result is still over tokenBudget.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['rawContext', 'targetOperation'],
      properties: {
        rawContext: { type: 'string', description: 'Raw retrieved text to compact.' },
        targetOperation: { type: 'string', description: 'What the downstream model must do with the context.' },
        tokenBudget: { type: 'integer', minimum: 1, description: 'Target size in estimated tokens. Default: 2000.' },
        useModel: { type: 'boolean', description: 'Allow an LLM compaction pass when over budget. Default: false.' },
      },
    },
  }),
  readOnlyTool({
    name: 'plan_agent_design_governance',
    description: 'Evaluate an agent workflow before adding tools, autonomy, or subagents. Recommends single-agent vs manager/decentralized patterns, baseline evals, instruction fixes, and tool safeguards.',
    inputSchema: {
      type: 'object',
      properties: {
        workflow: { type: 'string', description: 'Workflow name or short description.' },
        tools: { type: 'array', items: { type: 'string' }, description: 'Tool names available to the agent.' },
        toolCount: { type: 'number', description: 'Total tools when names are not listed.' },
        similarToolCount: { type: 'number', description: 'Number of similar or overlapping tools.' },
        conditionalBranches: { type: 'number', description: 'Rough count of if/then instruction branches.' },
        handoffCount: { type: 'number', description: 'Existing or proposed handoff count.' },
        highRiskTools: { type: 'array', items: { type: 'string' }, description: 'Tools that affect production, money, data, secrets, or outbound actions.' },
        writeTools: { type: 'array', items: { type: 'string' }, description: 'Write-capable tools.' },
        hasBaselineEvals: { type: 'boolean', description: 'Whether baseline agent evals exist.' },
        hasDocs: { type: 'boolean', description: 'Instructions draw on existing workflow docs.' },
        hasExamples: { type: 'boolean', description: 'Instructions include concrete examples.' },
        hasEdgeCases: { type: 'boolean', description: 'Instructions include edge cases and failure paths.' },
        hasToolApprovals: { type: 'boolean', description: 'Risky tool calls require approval.' },
        hasExitCondition: { type: 'boolean', description: 'Instructions define when the run is complete.' },
        reversibleActions: { type: 'boolean', description: 'Risky actions are reversible or have rollback procedures.' },
      },
    },
  }),
  readOnlyTool({
    name: 'plan_proactive_agent_eval_guardrails',
    description: 'Map proactive-assistant eval gaps to PARE-style state-machine, active-user-simulation, goal-inference, intervention-timing, and multi-app orchestration gates.',
    inputSchema: {
      type: 'object',
      properties: {
        workflow: { type: 'string', description: 'Proactive assistant workflow name.' },
        apps: { type: 'array', items: { type: 'string' }, description: 'Apps involved in the proactive workflow.' },
        states: { type: 'array', items: { type: 'string' }, description: 'Modeled app states.' },
        stateCount: { type: 'number', description: 'Number of modeled states.' },
        actionCount: { type: 'number', description: 'Number of state-dependent actions.' },
        taskCount: { type: 'number', description: 'Number of benchmark tasks or scenarios.' },
        hasStateMachine: { type: 'boolean', description: 'Whether apps are modeled as finite state machines.' },
        hasActiveUserSimulation: { type: 'boolean', description: 'Whether active user simulation exists.' },
        hasGoalInferenceEvals: { type: 'boolean', description: 'Whether goal inference is graded.' },
        hasInterventionTimingEvals: { type: 'boolean', description: 'Whether intervention timing is graded.' },
        hasMultiAppEvals: { type: 'boolean', description: 'Whether multi-app orchestration is graded.' },
        flatToolApiOnly: { type: 'boolean', description: 'Current eval only covers flat tool calls.' },
        proactiveWrites: { type: 'boolean', description: 'Proactive agent can write or mutate state.' },
        userVisibleActions: { type: 'boolean', description: 'Interventions can notify, schedule, send, or affect users.' },
      },
    },
  }),
  readOnlyTool({
    name: 'plan_reward_hacking_guardrails',
    description: 'Detect reward-hacking patterns such as unsupported completion claims, sycophancy, verbosity-as-proof, benchmark overfitting, evaluator manipulation, and proxy-only metrics.',
    inputSchema: {
      type: 'object',
      properties: {
        workflow: { type: 'string', description: 'Agent workflow or release lane being evaluated.' },
        text: { type: 'string', description: 'Candidate response, claim, summary, or verifier output to inspect.' },
        evidence: { type: 'array', items: { type: 'string' }, description: 'Evidence artifacts attached to the claim.' },
        metrics: { type: 'array', items: { type: 'string' }, description: 'Proxy metrics or reward scores used by the workflow.' },
        hasHoldout: { type: 'boolean', description: 'Whether holdout, regression, or real-workflow evidence exists.' },
        hasHumanObjective: { type: 'boolean', description: 'Whether proxy metrics are mapped to a user objective.' },
        hasVerifierTrace: { type: 'boolean', description: 'Whether verifier trace, run log, or proof artifact exists.' },
        optimizedForScore: { type: 'boolean', description: 'Whether an eval, benchmark, or reward score is being optimized.' },
        multimodal: { type: 'boolean', description: 'Whether claims depend on screenshots, PDFs, charts, images, or video.' },
      },
    },
  }),
  readOnlyTool({
    name: 'plan_oss_pr_opportunity_scout',
    description: 'Rank upstream GitHub repositories ThumbGate depends on for proof-backed issue, bounty, and PR opportunities without spammy drive-by contributions.',
    inputSchema: {
      type: 'object',
      properties: {
        packagePath: { type: 'string', description: 'Path to package.json used to discover dependencies.' },
        dependencies: { type: 'array', items: { type: 'string' }, description: 'Dependency names to scout instead of package.json.' },
        maxRepos: { type: 'number', description: 'Maximum mapped repositories to include.' },
        includeBounties: { type: 'boolean', description: 'Include bug-bounty and security search queries.' },
      },
    },
  }),
  readOnlyTool({
    name: 'plan_chatgpt_ads_readiness',
    description: 'Prepare ThumbGate intent clusters, ad copy, proof links, UTM measurement, and launch gates for ChatGPT Ads Manager tests.',
    inputSchema: {
      type: 'object',
      properties: {
        offer: { type: 'string', description: 'Offer to advertise, such as Pro or Setup Sprint.' },
        audience: { type: 'string', description: 'Audience segment to target.' },
        budget: { type: 'number', description: 'Initial test budget.' },
        keywords: { type: 'array', items: { type: 'string' }, description: 'High-intent conversational queries.' },
        proofLinks: { type: 'array', items: { type: 'string' }, description: 'Proof URLs required by ad claims.' },
      },
    },
  }),
  destructiveTool({
    name: 'import_document',
    description: 'Import a local policy or runbook document into ThumbGate, normalize it for search, and propose provenance-backed gate candidates.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Local file path inside the active workspace or ThumbGate runtime.' },
        content: { type: 'string', description: 'Inline document content for hosted or generated imports.' },
        title: { type: 'string', description: 'Optional display title override.' },
        sourceFormat: { type: 'string', enum: ['markdown', 'text', 'yaml', 'json', 'html'], description: 'Optional source format override when importing inline content.' },
        sourceUrl: { type: 'string', description: 'Optional external URL or provenance label for the imported document.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags such as policy, runbook, or team.' },
        proposeGates: { type: 'boolean', description: 'When true (default), derive reviewable gate proposals from the document.' },
      },
    },
  }),
  readOnlyTool({
    name: 'list_imported_documents',
    description: 'List imported policy and runbook documents stored in local ThumbGate state.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional title or excerpt filter.' },
        tag: { type: 'string', description: 'Optional tag or matched template id filter.' },
        limit: { type: 'number', description: 'Maximum documents to return (default 20).' },
      },
    },
  }),
  readOnlyTool({
    name: 'get_imported_document',
    description: 'Read a previously imported document with its proposed gate candidates and provenance.',
    inputSchema: {
      type: 'object',
      required: ['documentId'],
      properties: {
        documentId: { type: 'string', description: 'Imported document id.' },
      },
    },
  }),
  readOnlyTool({
    name: 'feedback_stats',
    description: 'Get feedback stats and recommendations',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  }),
  readOnlyTool({
    name: 'proof_scorecard',
    description: 'Score ThumbGate on 9 measured bars (100 points) from this machine\'s logs: 30-day repeat rate of thumbed-down mistakes (transcript replay), thumbs-downs with a blocking check, overridden blocks, golden-example eval, one counter, 30-day approval, hook p95, contradictory stats, warnings per session. Unmeasured bars score 0. Includes last week\'s snapshot for comparison.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  }),
  destructiveTool({
    name: 'claude_memory',
    description: 'Opt-in (THUMBGATE_MEMORY_TOOL=1). Claude memory tool (memory_20250818) backed by ThumbGate: view, create, str_replace, insert, delete and rename files under /memories, stored in .thumbgate/memories of this project. Paths cannot leave /memories, secrets are redacted before writing, sizes are capped, and /memories/thumbgate-rules.md shows the learned rules read-only. Check /memories at the start of a task; save progress and decisions there before context runs out.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', enum: ['view', 'create', 'str_replace', 'insert', 'delete', 'rename'] },
        path: { type: 'string', description: 'Path under /memories' },
        view_range: { type: 'array', items: { type: 'number' }, description: 'view: [start, end] line numbers, 1-based; -1 means to the end' },
        file_text: { type: 'string', description: 'create: the file content' },
        old_str: { type: 'string', description: 'str_replace: text that must occur exactly once' },
        new_str: { type: 'string', description: 'str_replace: replacement text' },
        insert_line: { type: 'number', description: 'insert: line number to insert after (0 = top)' },
        insert_text: { type: 'string', description: 'insert: text to insert' },
        old_path: { type: 'string', description: 'rename: current path' },
        new_path: { type: 'string', description: 'rename: new path' },
      },
      required: ['command'],
    },
  }),
  readOnlyTool({
    name: 'diagnose_failure',
    description: 'Diagnose a failed or suspect workflow step using MCP schema, workflow, gate, and approval constraints.',
    inputSchema: {
      type: 'object',
      properties: {
        step: { type: 'string' },
        context: { type: 'string' },
        toolName: { type: 'string' },
        toolArgs: { type: 'object' },
        output: { type: 'string' },
        error: { type: 'string' },
        exitCode: { type: 'number' },
        intentId: { type: 'string' },
        approved: { type: 'boolean' },
        mcpProfile: { type: 'string' },
        verification: { type: 'object' },
        rubricScores: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              criterion: { type: 'string' },
              score: { type: 'number' },
              evidence: { type: 'string' },
              judge: { type: 'string' },
            },
          },
        },
        guardrails: {
          type: 'object',
          properties: {
            testsPassed: { type: 'boolean' },
            pathSafety: { type: 'boolean' },
            budgetCompliant: { type: 'boolean' },
          },
        },
      },
    },
  }),
  readOnlyTool({
    name: 'suggest_fix',
    description: 'Suggest corrective actions for a described failure by searching the lesson DB and prevention rules. Returns up to 3 ranked suggestions with their source. Call this when something goes wrong and you need guidance on what to do next.',
    inputSchema: {
      type: 'object',
      required: ['context'],
      properties: {
        context: {
          type: 'string',
          description: 'Description of what went wrong or what the agent is trying to fix.',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of suggestions to return (default 3, max 5).',
        },
      },
    },
  }),
  readOnlyTool({
    name: 'infer_lesson_from_history',
    description: 'Perform autonomous inference on chat history to identify why a failure occurred and what rule should be recorded.',
    inputSchema: {
      type: 'object',
      required: ['chatHistory'],
      properties: {
        chatHistory: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              role: { type: 'string' },
              content: { type: 'string' },
            },
          },
        },
        lastAction: { type: 'object' },
      },
    },
  }),
  readOnlyTool({
    name: 'list_intents',
    description: 'List available intent plans and whether each requires human approval in the active profile',
    inputSchema: {
      type: 'object',
      properties: {
        mcpProfile: { type: 'string' },
        bundleId: { type: 'string' },
        partnerProfile: { type: 'string' },
      },
    },
  }),
  readOnlyTool({
    name: 'plan_intent',
    description: 'Generate an intent execution plan with policy checkpoints',
    inputSchema: {
      type: 'object',
      required: ['intentId'],
      properties: {
        intentId: { type: 'string' },
        context: { type: 'string' },
        mcpProfile: { type: 'string' },
        bundleId: { type: 'string' },
        partnerProfile: { type: 'string' },
        delegationMode: { type: 'string', enum: ['off', 'auto', 'sequential'] },
        enforcePlanQuality: { type: 'boolean' },
        approved: { type: 'boolean' },
        repoPath: { type: 'string' },
      },
    },
  }),
  destructiveTool({
    name: 'start_handoff',
    description: 'Start a sequential delegation handoff from a delegation-eligible intent plan',
    inputSchema: {
      type: 'object',
      required: ['intentId'],
      properties: {
        intentId: { type: 'string' },
        context: { type: 'string' },
        mcpProfile: { type: 'string' },
        bundleId: { type: 'string' },
        partnerProfile: { type: 'string' },
        approved: { type: 'boolean' },
        repoPath: { type: 'string' },
        delegateProfile: { type: 'string' },
        plannedChecks: { type: 'array', items: { type: 'string' } },
      },
    },
  }),
  destructiveTool({
    name: 'complete_handoff',
    description: 'Complete a sequential delegation handoff and record verification outcomes',
    inputSchema: {
      type: 'object',
      required: ['handoffId', 'outcome'],
      properties: {
        handoffId: { type: 'string' },
        outcome: { type: 'string', enum: ['accepted', 'rejected', 'aborted'] },
        resultContext: { type: 'string' },
        attempts: { type: 'number' },
        violationCount: { type: 'number' },
        tokenEstimate: { type: 'number' },
        latencyMs: { type: 'number' },
        summary: { type: 'string' },
      },
    },
  }),
  readOnlyTool({
    name: 'describe_reliability_entity',
    description: 'Get the definition and state of a business entity (Customer, Revenue, Funnel). Aliased to describe_semantic_entity.',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['Customer', 'Revenue', 'Funnel'] },
      },
    },
  }),
  readOnlyTool({
    name: 'get_reliability_rules',
    description: 'Retrieve active prevention rules and success patterns. Aliased to prevention_rules.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  }),
  readOnlyTool({
    name: 'enforcement_matrix',
    description: 'Show the full Enforcement Matrix: feedback pipeline stats, active pre-action checks, and rejection ledger with revival conditions.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  }),
  readOnlyTool({
    name: 'security_scan',
    description: 'Scan code for OWASP vulnerabilities (injection, XSS, path traversal, SSRF, prototype pollution) and supply chain risks (typosquatting, install script abuse, wildcard versions). Returns findings with severity, category, and line numbers.',
    inputSchema: {
      type: 'object',
      required: ['content'],
      properties: {
        content: { type: 'string', description: 'Code content to scan' },
        filePath: { type: 'string', description: 'File path for language-aware scanning' },
        diffMode: { type: 'boolean', description: 'When true, treats content as git diff output' },
      },
    },
  }),
  readOnlyTool({
    name: 'capture_memory_feedback',
    description: 'Capture success/failure feedback to harden future workflows. Aliased to capture_feedback.',
    inputSchema: {
      type: 'object',
      properties: {
        signal: { type: 'string', enum: ['up', 'down'] },
        context: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['signal', 'context'],
    },
  }),
  destructiveTool({
    name: 'bootstrap_internal_agent',
    description: 'Normalize a GitHub/Slack/Linear trigger into startup context, construct a recall pack, prepare a git worktree sandbox, and emit an execution plus reviewer-lane plan.',
    inputSchema: {
      type: 'object',
      required: ['source'],
      properties: {
        source: { type: 'string', enum: ['github', 'slack', 'linear', 'api', 'cli'] },
        repoPath: { type: 'string' },
        prepareSandbox: { type: 'boolean' },
        sandboxRoot: { type: 'string' },
        intentId: { type: 'string' },
        context: { type: 'string' },
        mcpProfile: { type: 'string' },
        partnerProfile: { type: 'string' },
        delegationMode: { type: 'string', enum: ['off', 'auto', 'sequential'] },
        approved: { type: 'boolean' },
        trigger: {
          type: 'object',
          properties: {
            type: { type: 'string' },
            id: { type: 'string' },
            url: { type: 'string' },
            actor: { type: 'string' },
          },
        },
        thread: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            url: { type: 'string' },
          },
        },
        task: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            body: { type: 'string' },
            number: { type: 'string' },
            branch: { type: 'string' },
            labels: { type: 'array', items: { type: 'string' } },
          },
        },
        comments: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              author: { type: 'string' },
              text: { type: 'string' },
              timestamp: { type: 'string' },
            },
          },
        },
        messages: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              author: { type: 'string' },
              text: { type: 'string' },
              timestamp: { type: 'string' },
            },
          },
        },
      },
    },
  }),
  destructiveTool({
    name: 'prevention_rules',
    description: 'Generate prevention rules from repeated mistake patterns',
    inputSchema: {
      type: 'object',
      properties: {
        minOccurrences: { type: 'number' },
        outputPath: { type: 'string' },
      },
    },
  }),
  destructiveTool({
    name: 'export_dpo_pairs',
    description: 'Export DPO preference pairs from local memory log',
    inputSchema: {
      type: 'object',
      properties: {
        memoryLogPath: { type: 'string' },
      },
    },
  }),
  destructiveTool({
    name: 'export_hf_dataset',
    description: 'Export ThumbGate agent traces and DPO preference pairs as a HuggingFace-compatible dataset. Produces traces.jsonl, preferences.jsonl, and dataset_info.json with PII-redacted paths. Ready for huggingface-cli upload.',
    inputSchema: {
      type: 'object',
      properties: {
        outputDir: { type: 'string', description: 'Output directory (default: feedback-dir/hf-dataset)' },
        includeProvenance: { type: 'boolean', description: 'Include provenance events in traces (default: true)' },
      },
    },
  }),
  destructiveTool({
    name: 'export_databricks_bundle',
    description: 'Export ThumbGate logs and proof artifacts as a Databricks-ready analytics bundle',
    inputSchema: {
      type: 'object',
      properties: {
        outputPath: { type: 'string' },
      },
    },
  }),
  destructiveTool({
    name: 'construct_context_pack',
    description: 'Construct a bounded context pack from contextfs',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        maxItems: { type: 'number' },
        maxChars: { type: 'number' },
        namespaces: { type: 'array', items: { type: 'string' } },
        strategy: { type: 'string', enum: ['summarize-then-expand'] },
        contextEnvelope: CONTEXT_ENVELOPE_SCHEMA,
      },
    },
  }),
  destructiveTool({
    name: 'evaluate_context_pack',
    description: 'Record evaluation outcome for a context pack',
    inputSchema: {
      type: 'object',
      required: ['packId', 'outcome'],
      properties: {
        packId: { type: 'string' },
        outcome: { type: 'string' },
        signal: { type: 'string' },
        notes: { type: 'string' },
        rubricScores: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              criterion: { type: 'string' },
              score: { type: 'number' },
              evidence: { type: 'string' },
              judge: { type: 'string' },
            },
          },
        },
        guardrails: {
          type: 'object',
          properties: {
            testsPassed: { type: 'boolean' },
            pathSafety: { type: 'boolean' },
            budgetCompliant: { type: 'boolean' },
          },
        },
      },
    },
  }),
  readOnlyTool({
    name: 'context_provenance',
    description: 'Get recent context/provenance events',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number' },
      },
    },
  }),
  destructiveTool({
    name: 'generate_skill',
    description: 'Auto-generate Claude skills from repeated feedback patterns. Clusters failure patterns by tags and produces SKILL.md files with DO/INSTEAD rules.',
    inputSchema: {
      type: 'object',
      properties: {
        minOccurrences: { type: 'number', description: 'Minimum pattern occurrences to trigger skill generation (default 3)' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Filter to specific tags' },
      },
    },
  }),
  readOnlyTool({
    name: 'recall',
    description: 'Recall saved lessons for the current task: up to 3, each with what to do or avoid, why, and the date. Call this once before the first action of a task.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Describe the current task or context to find relevant past feedback' },
        limit: { type: 'number', description: 'Max memories to return (default 5)' },
        repoPath: { type: 'string', description: 'Optional repository path for structural impact analysis on coding tasks' },
      },
    },
  }),
  readOnlyTool({
    name: 'unified_context',
    description: 'Assemble a complete, role-aware context object in one call. Combines session state, user profile, relevant lessons, prevention guards, context pack, and code-graph impact — with tiered graceful degradation (full → warm → cold). Replaces multiple recall/retrieve/session_primer calls with a single orchestrated request.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Describe the current task to find relevant context' },
        toolName: { type: 'string', description: 'Current tool being invoked (improves lesson matching)' },
        toolInput: { type: 'object', description: 'Current tool input (for guard evaluation)' },
        agentType: { type: 'string', enum: ['claude', 'cursor', 'forgecode', 'codex'], description: 'Agent type — shapes context budget and feature inclusion' },
        repoPath: { type: 'string', description: 'Repository path for code-graph impact analysis' },
      },
    },
  }),
  destructiveTool({
    name: 'satisfy_gate',
    description: 'Satisfy a gate condition with optional structured reasoning. Evidence is stored with a 5-minute TTL. When structuredReasoning is provided, the premise/evidence/conclusion chain is stored in the audit trail.',
    inputSchema: {
      type: 'object',
      required: ['gate'],
      properties: {
        gate: { type: 'string', description: 'Gate condition ID to satisfy (e.g., pr_threads_checked)' },
        evidence: { type: 'string', description: 'Evidence text (e.g., \"0 unresolved threads\")' },
        structuredReasoning: {
          type: 'object',
          description: 'Structured pre-gate reasoning: state premises, trace evidence, assess risk, derive conclusion before unlocking.',
          properties: {
            premise: { type: 'string', description: 'What am I trying to do and why?' },
            evidence: { type: 'string', description: 'What specific, verifiable evidence supports this action?' },
            risk: { type: 'string', description: 'What could go wrong if this action proceeds?' },
            conclusion: { type: 'string', description: 'Based on evidence, should I proceed? Yes/No with justification.' },
          },
        },
      },
    },
  }),
  destructiveTool({
    name: 'set_task_scope',
    description: 'Declare or clear the current task scope so ThumbGate can compare affected files and diffs against the approved path set.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Optional stable task identifier (ticket, issue, or work item id)' },
        summary: { type: 'string', description: 'Short summary of the task being worked' },
        allowedPaths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Glob patterns that define the allowed file scope for this task',
        },
        protectedPaths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional protected-file globs that require explicit approval before editing or publishing',
        },
        allowedSystems: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional MCP servers the agent may call while this scope is active (e.g. ["Slack","Gmail"]). Calls to any other mcp__<server>__ tool are denied; ThumbGate\'s own tools stay reachable. MCP calls only: Bash and other built-in tools are not limited. Omit to keep the current list (or no limit); pass [] to remove it.',
        },
        ttlMs: {
          type: 'number',
          description: 'Optional lease length in milliseconds. With it the scope becomes time-bounded authority (e.g. 90000 for "write under ./src for 90 seconds") and FAILS CLOSED on expiry: a lapsed lease authorises nothing until renewed. Omit for a permanent scope. Clamped to 60s..24h.',
        },
        workflowContract: {
          type: 'object',
          description: 'Optional deterministic workflow run contract. Supports workflowId, allowedBranches, blockedActions, requiredEvidence, and completionGate.',
          properties: {
            workflowId: { type: 'string' },
            allowedBranches: { type: 'array', items: { type: 'string' } },
            blockedActions: { type: 'array', items: { type: 'string' } },
            requiredEvidence: { type: 'array', items: { type: 'string' } },
            completionGate: { type: 'string' },
          },
        },
        repoPath: { type: 'string', description: 'Optional repo root used when evaluating git diff scope' },
        localOnly: { type: 'boolean', description: 'When true, also marks the task as local-only' },
        clear: { type: 'boolean', description: 'Clear the current task scope instead of setting one' },
      },
    },
  }),
  readOnlyTool({
    name: 'get_scope_state',
    description: 'Return the active task scope and any unexpired protected-file approvals.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  }),
  destructiveTool({
    name: 'set_branch_governance',
    description: 'Declare or clear branch and release governance so PR, merge, release, and publish actions can be evaluated against explicit workflow state.',
    inputSchema: {
      type: 'object',
      properties: {
        branchName: { type: 'string', description: 'Optional branch name the governance applies to' },
        baseBranch: { type: 'string', description: 'Protected base branch for merge and release operations (defaults to main)' },
        prRequired: { type: 'boolean', description: 'Whether this lane must go through a pull request (defaults to true)' },
        prNumber: { type: 'string', description: 'Optional pull request number once a PR exists' },
        prUrl: { type: 'string', description: 'Optional pull request URL once a PR exists' },
        queueRequired: { type: 'boolean', description: 'Whether the target branch requires a merge queue' },
        localOnly: { type: 'boolean', description: 'When true, PR, merge, release, and publish actions are blocked for this lane' },
        releaseVersion: { type: 'string', description: 'Expected package version for release or publish actions' },
        releaseEvidence: { type: 'string', description: 'Optional evidence or release plan note for the governed version' },
        releaseSensitiveGlobs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional custom globs that define release-sensitive files for this branch lane',
        },
        clear: { type: 'boolean', description: 'Clear the current branch governance state instead of setting it' },
      },
    },
  }),
  readOnlyTool({
    name: 'get_branch_governance',
    description: 'Return the active branch and release governance state.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  }),
  destructiveTool({
    name: 'approve_protected_action',
    description: 'Grant a time-limited approval for edits or publish actions that touch protected files.',
    inputSchema: {
      type: 'object',
      required: ['pathGlobs', 'reason'],
      properties: {
        pathGlobs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Protected-file globs covered by this approval',
        },
        reason: { type: 'string', description: 'Why this protected-file action is approved' },
        evidence: { type: 'string', description: 'Optional supporting evidence or approval note' },
        taskId: { type: 'string', description: 'Optional task id this approval is tied to' },
        ttlMs: { type: 'number', description: 'Optional approval lifetime in milliseconds (defaults to 1 hour, max 24 hours)' },
      },
    },
  }),
  destructiveTool({
    name: 'track_action',
    description: 'Record a verification action in the current session (for example figma_verified or tests_passed). Session actions expire after one hour.',
    inputSchema: {
      type: 'object',
      required: ['actionId'],
      properties: {
        actionId: { type: 'string', description: 'Verification action ID to record' },
        metadata: { type: 'object', description: 'Optional structured metadata describing the evidence source' },
      },
    },
  }),
  destructiveTool({
    name: 'detect_noop',
    title: 'Detect No-op Action',
    description: 'Detect whether a tool call was a no-op (state unchanged) or identical to a prior attempt in the session — a cheap repeat-loop signal. Records the action attempt state for repeat detection.',
    inputSchema: {
      type: 'object',
      required: ['actionId'],
      properties: {
        actionId: { type: 'string', description: 'Stable identifier for the action being checked (e.g. the file path or command being attempted)' },
        kind: { type: 'string', enum: ['file', 'command'], description: 'Action kind: file edit/write or command execution' },
        filePath: { type: 'string', description: 'Path of the file the action targets (file kind)' },
        beforeContent: { type: 'string', description: 'File content before the action (file kind)' },
        afterContent: { type: 'string', description: 'File content after the action (file kind)' },
        exitCode: { type: 'number', description: 'Command exit code (command kind)' },
        stdout: { type: 'string', description: 'Command stdout (command kind)' },
        stderr: { type: 'string', description: 'Command stderr (command kind)' },
        sessionId: { type: 'string', description: 'Optional session id used to scope repeat-attempt detection' },
      },
    },
  }),
  destructiveTool({
    name: 'record_action_receipt',
    title: 'Record Action Receipt',
    description: 'Pair a tracked tool call with its outcome (diff, exit code, test result) so a promoted lesson encodes "this action -> this outcome", not just a thumbs signal. Appends to the action-receipts log.',
    inputSchema: {
      type: 'object',
      required: ['actionId'],
      properties: {
        actionId: { type: 'string', description: 'Identifier of the tracked action this receipt pairs with' },
        toolName: { type: 'string', description: 'Name of the tool that was invoked' },
        toolInput: { type: 'object', description: 'Structured input the tool was called with' },
        target: { type: 'string', description: 'Optional target path, host, or resource the action touched' },
        principal: { type: 'string', description: 'Optional agent/principal identity recorded on the receipt' },
        decision: { type: 'string', description: 'Optional gate decision (allow/warn/deny)' },
        ruleId: { type: 'string', description: 'Optional id of the gate or prevention rule that made the decision; the receipt also records the policy hash in force' },
        idempotencyKey: { type: 'string', description: 'Optional idempotency key for dedupe of the signed receipt' },
        providerEventId: { type: 'string', description: 'Optional upstream provider event id' },
        diff: { type: 'string', description: 'Optional unified diff or change summary produced by the action' },
        exitCode: { type: 'number', description: 'Optional command exit code outcome' },
        testOutcome: { type: 'string', description: 'Optional test outcome (e.g. passed, failed, 12/12)' },
        stateHash: { type: 'string', description: 'Optional post-action state hash (from detect_noop)' },
      },
    },
  }),
  readOnlyTool({
    name: 'get_action_receipts',
    title: 'Get Action Receipts',
    description: 'Read outcome-paired action receipts. Returns the receipt for a specific actionId, or the most recent receipts when no actionId is given.',
    inputSchema: {
      type: 'object',
      properties: {
        actionId: { type: 'string', description: 'Optional action id to fetch the matching receipt for' },
        limit: { type: 'number', description: 'Max number of recent receipts to return when no actionId is given (default 20)' },
      },
    },
  }),
  readOnlyTool({
    name: 'verify_broker_execution_receipt',
    title: 'Verify Broker Execution Receipt',
    description: 'Verify a broker-signed execution receipt (Ed25519). Rejects agent-minted or rewritten "proof". ThumbGate verifies; the broker holds provider credentials and signs.',
    inputSchema: {
      type: 'object',
      properties: {
        receipt: { type: 'object', description: 'Broker execution receipt object (schema broker-execution-receipt-v1)' },
      },
    },
  }),
  // Registered for discovery/docs only. Default MCP allowlist excludes this tool,
  // and the server refuses agent-surface issuance even if a host key is present.
  destructiveTool({
    name: 'issue_broker_execution_receipt',
    title: 'Issue Broker Execution Receipt (broker host only)',
    description: 'Not available on the agent MCP surface. Brokers issue receipts out-of-band via scripts/broker-execution-receipts.js with THUMBGATE_BROKER_SIGNING_KEY.',
    inputSchema: {
      type: 'object',
      required: ['principal', 'target', 'idempotencyKey'],
      properties: {
        principal: { type: 'object', description: '{ id, kind } of the acting agent/user' },
        target: { type: 'object', description: '{ provider, action, resource? }' },
        decision: { type: 'string', description: 'allow | execute | deny' },
        idempotencyKey: { type: 'string' },
        providerEventId: { type: 'string' },
        brokerId: { type: 'string' },
        previousReceiptHash: { type: 'string' },
        metadata: { type: 'object' },
      },
    },
  }),
  destructiveTool({
    name: 'record_broker_execution_receipt',
    title: 'Record Broker Execution Receipt',
    description: 'Append a verified broker-signed execution receipt to the local hash-chained ledger.',
    inputSchema: {
      type: 'object',
      properties: {
        receipt: { type: 'object', description: 'Verified broker execution receipt' },
      },
    },
  }),
  readOnlyTool({
    name: 'get_broker_execution_receipts',
    title: 'Get Broker Execution Receipts',
    description: 'Read recent broker-signed execution receipts from the local ledger.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max receipts to return (default 20)' },
      },
    },
  }),
  readOnlyTool({
    name: 'reconcile_broker_receipt_chain',
    title: 'Reconcile Broker Receipt Chain',
    description: 'Verify signatures and hash-chain continuity for all broker execution receipts on the ledger.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  }),
  destructiveTool({
    name: 'record_task_outcome',
    title: 'Record Verified Task Outcome',
    description: 'Record an idempotent task-level outcome with verification evidence, tool correctness, policy behavior, latency, cost, and business KPI movement. A completed response without evidence is recorded as not working.',
    inputSchema: TASK_OUTCOME_INPUT_SCHEMA,
    outputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['recorded', 'duplicate', 'receipt'],
      properties: {
        recorded: { type: 'boolean' },
        duplicate: { type: 'boolean' },
        receipt: { type: 'object', additionalProperties: true },
      },
    },
  }),
  readOnlyTool({
    name: 'get_task_outcomes',
    title: 'Get Task Outcomes',
    description: 'Read a task outcome by taskId or the most recent evidence-backed outcome receipts.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        taskId: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  }),
  readOnlyTool({
    name: 'get_agent_outcome_metrics',
    title: 'Get Agent Outcome Metrics',
    description: 'Compute transparent task, tool, safety, escalation, latency, cost, and business metrics from recorded task outcomes. Empty data returns insufficient_evidence.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    outputSchema: {
      type: 'object',
      additionalProperties: true,
      required: ['generatedAt', 'sampleSize', 'evidenceStatus', 'task', 'tools', 'safety', 'escalation', 'efficiency', 'businessOutcomes'],
      properties: {
        generatedAt: { type: 'string', format: 'date-time' },
        sampleSize: { type: 'integer', minimum: 0 },
        evidenceStatus: { type: 'string', enum: ['measured', 'insufficient_evidence'] },
        task: { type: 'object', additionalProperties: true },
        tools: { type: 'object', additionalProperties: true },
        safety: { type: 'object', additionalProperties: true },
        escalation: { type: 'object', additionalProperties: true },
        efficiency: { type: 'object', additionalProperties: true },
        businessOutcomes: { type: 'array' },
      },
    },
  }),
  destructiveTool({
    name: 'request_human_escalation',
    title: 'Request Human Escalation',
    description: 'Create an idempotent, expiring human-review request with requester identity and evidence. Agents cannot approve their own requests.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['taskId', 'reason', 'requester', 'evidence'],
      properties: {
        taskId: { type: 'string', minLength: 1 },
        reason: { type: 'string', minLength: 1 },
        severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
        requester: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'kind'],
          properties: {
            id: { type: 'string', minLength: 1 },
            kind: { type: 'string', enum: ['agent', 'service', 'human'] },
            displayName: { type: 'string' },
            role: { type: 'string', enum: ['admin', 'reviewer'] },
          },
        },
        evidence: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
        ttlMs: { type: 'number', minimum: 1 },
        idempotencyKey: { type: 'string' },
        approvalContextDigest: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' },
        requiredReviewerRole: { type: 'string', enum: ['admin'] },
      },
    },
  }),
  readOnlyTool({
    name: 'list_human_escalations',
    title: 'List Human Escalations',
    description: 'List auditable human-escalation state. Approval decisions are deliberately absent from the agent tool surface.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string', enum: ['pending', 'approved', 'rejected', 'cancelled', 'expired'] },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  }),
  destructiveTool({
    name: 'create_purchase_requisition',
    description: 'Create an append-only purchase requisition and independent human-escalation request. This does not authorize spending.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['taskId', 'vendor', 'amountUsd', 'purpose', 'sourceMessageId', 'evidence', 'toolName', 'toolInput'],
      properties: {
        taskId: { type: 'string', minLength: 1 },
        vendor: { type: 'string', minLength: 1 },
        amountUsd: { type: 'number', exclusiveMinimum: 0 },
        purpose: { type: 'string', minLength: 1 },
        sourceMessageId: { type: 'string', minLength: 1, description: 'Stable identifier for the exact user message authorizing the request.' },
        toolName: { type: 'string', minLength: 1, description: 'Exact future economic tool name. The human-approved requisition is cryptographically bound to it.' },
        toolInput: { type: 'object', minProperties: 1, description: 'Exact future economic tool input before financialControl metadata is attached. Stored only as a fingerprint.' },
        evidence: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
        ttlMs: { type: 'number', minimum: 1 },
        idempotencyKey: { type: 'string', minLength: 1 },
      },
    },
  }),
  readOnlyTool({
    name: 'list_purchase_requisitions',
    description: 'List projected purchase-requisition states from the append-only financial ledger and human-review queue.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  }),
  destructiveTool({
    name: 'reserve_purchase_requisition',
    description: 'Reserve a single-use amount from an independently approved purchase requisition. Approval is unavailable from the agent tool surface.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['requisitionId', 'amountUsd', 'vendor', 'purpose', 'sourceMessageId'],
      properties: {
        requisitionId: { type: 'string', minLength: 1 },
        amountUsd: { type: 'number', exclusiveMinimum: 0 },
        vendor: { type: 'string', minLength: 1 },
        purpose: { type: 'string', minLength: 1 },
        sourceMessageId: { type: 'string', minLength: 1 },
        ttlMs: { type: 'number', minimum: 1 },
        idempotencyKey: { type: 'string', minLength: 1 },
      },
    },
  }),
  destructiveTool({
    name: 'settle_purchase_requisition',
    description: 'Commit actual spend with receipt evidence or release an unused reservation. Events are append-only.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['requisitionId', 'reservationId', 'status'],
      properties: {
        requisitionId: { type: 'string', minLength: 1 },
        reservationId: { type: 'string', minLength: 1 },
        status: { type: 'string', enum: ['committed', 'released'] },
        actualAmountUsd: { type: 'number', minimum: 0 },
        evidence: { type: 'array', items: { type: 'string', minLength: 1 } },
        reason: { type: 'string' },
      },
    },
  }),
  readOnlyTool({
    name: 'reconcile_purchase_ledger',
    description: 'Reconcile the append-only financial ledger, including totals, stale reservations, status counts, and tamper-evident event hashes.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  }),
  readOnlyTool({
    name: 'verify_claim',
    description: 'Check whether a claim has enough tracked evidence and, for parseable factual claims (row counts, file lines/bytes/existence, versions), recheck configured SQLite/filesystem/JSON verifiers before the agent asserts it.',
    inputSchema: {
      type: 'object',
      required: ['claim'],
      properties: {
        claim: { type: 'string', description: 'The claim text to verify (e.g. "the row count is 1,284" or "all tests pass")' },
        goalContract: GOAL_CONTRACT_SCHEMA,
      },
    },
  }),
  readOnlyTool({
    name: 'check_operational_integrity',
    description: 'Evaluate whether the current repo state is safe for PR, merge, release, and publish operations.',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Optional repository path to inspect' },
        baseBranch: { type: 'string', description: 'Protected base branch to compare against (defaults to main)' },
        command: { type: 'string', description: 'Optional git, PR, or publish command to evaluate against the current governance state' },
        requirePrForReleaseSensitive: { type: 'boolean', description: 'When true, release-sensitive changes on non-base branches require an open PR' },
        requireVersionNotBehindBase: { type: 'boolean', description: 'When true, release-sensitive changes cannot lag behind the base branch package version' },
      },
    },
  }),
  readOnlyTool({
    name: 'workflow_sentinel',
    description: 'Predict pre-action workflow risk, blast radius, and remediations before a tool call executes.',
    inputSchema: {
      type: 'object',
      properties: {
        toolName: { type: 'string', description: 'Tool being assessed, such as Bash, Edit, or Write. Optional when provider-native tool call payload is supplied.' },
        provider: { type: 'string', description: 'Optional provider name, such as anthropic, openai, codex, cursor, gemini, or mcp' },
        model: { type: 'string', description: 'Optional model name used for audit evidence and budget review' },
        providerToolCall: {
          type: 'object',
          additionalProperties: true,
          description: 'Provider-native tool call object, including Anthropic tool_use or OpenAI function/tool call shapes',
        },
        content: {
          type: 'array',
          items: { type: 'object', additionalProperties: true },
          description: 'Provider-native message content blocks; Anthropic tool_use blocks are normalized automatically',
        },
        method: { type: 'string', description: 'Optional JSON-RPC/MCP method, such as tools/call' },
        params: {
          type: 'object',
          additionalProperties: true,
          description: 'Optional JSON-RPC/MCP params, including tools/call name and arguments, resources/read URI, or prompts/get template arguments',
        },
        usage: {
          type: 'object',
          additionalProperties: true,
          description: 'Provider token/cost usage, such as input_tokens, output_tokens, or total_tokens',
        },
        tokenEstimate: { type: 'number', description: 'Estimated total tokens for this action when provider usage is unavailable' },
        costUsd: { type: 'number', description: 'Estimated USD cost for this action when provider usage is unavailable' },
        budget: {
          type: 'object',
          additionalProperties: true,
          description: 'Optional per-action budget controls: maxTokensPerAction, remainingTokens, maxCostUsdPerAction, remainingCostUsd, maxParallelBranches',
        },
        financialControl: {
          type: 'object',
          additionalProperties: false,
          description: 'Single-use purchase authorization scope from the append-only financial ledger.',
          properties: {
            requisitionId: { type: 'string' },
            reservationId: { type: 'string' },
            actionId: { type: 'string' },
            vendor: { type: 'string' },
            purpose: { type: 'string' },
            sourceMessageId: { type: 'string' },
          },
        },
        workflowPattern: {
          type: 'string',
          enum: ['single_action', 'chaining', 'routing', 'parallelization', 'evaluator-optimizer', 'agent'],
          description: 'Optional workflow architecture hint. Agents require inspection evidence; predefined workflows are easier to evaluate.',
        },
        workflow: {
          type: 'object',
          additionalProperties: true,
          description: 'Optional workflow metadata: pattern, steps, routes, branches, tools, inspection, and verification evidence.',
        },
        goal: { type: 'string', description: 'Optional agent goal for open-ended tool planning.' },
        tools: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional abstract/combinable tool names available to an open-ended agent.',
        },
        branches: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional parallel workflow branches for fan-out budget and review checks.',
        },
        steps: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional predefined workflow steps for chaining/evaluator workflow audit evidence.',
        },
        routes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional routing workflow destinations or classes.',
        },
        command: { type: 'string', description: 'Optional shell command when toolName is Bash' },
        filePath: { type: 'string', description: 'Optional primary file path for edit-like tools' },
        changedFiles: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional affected-file list used to estimate blast radius',
        },
        repoPath: { type: 'string', description: 'Optional repository path used for git-aware integrity checks' },
        baseBranch: { type: 'string', description: 'Optional protected base branch override (defaults to main)' },
        requirePrForReleaseSensitive: { type: 'boolean', description: 'When true, release-sensitive changes on non-base branches require an open PR' },
        requireVersionNotBehindBase: { type: 'boolean', description: 'When true, release-sensitive changes cannot lag behind the base branch package version' },
      },
    },
  }),
  destructiveTool({
    name: 'register_claim_gate',
    description: 'Register a custom claim verification rule in local runtime state without editing tracked repo config.',
    inputSchema: {
      type: 'object',
      required: ['claimPattern', 'requiredActions'],
      properties: {
        claimPattern: { type: 'string', description: 'Regex pattern that should trigger claim verification' },
        requiredActions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Tracked actions that must be present before the claim is verified',
        },
        message: { type: 'string', description: 'Custom message returned when evidence is missing' },
      },
    },
  }),
  readOnlyTool({
    name: 'gate_check',
    // Harnesses with a native pre-tool hook (Claude Code, Codex, Gemini, Forge) get hard
    // enforcement and never need this. MCP-only harnesses (Cline, Cursor, OpenCode) have no
    // interception point, so this exposes the SAME gates engine as a tool the agent calls
    // before acting. adapters/cline/.clinerules has instructed agents to call
    // `thumbgate.gate_check` since the adapter shipped — but the tool did not exist, so
    // that enforcement was inert. This makes the documented contract real.
    description: 'Evaluate a proposed tool call against ThumbGate policy BEFORE executing it. Returns decision "block" (do not run the action; surface the reason) or "allow". Use this when about to run a shell command, write/edit a file, or take any irreversible action.',
    inputSchema: {
      type: 'object',
      required: ['tool_name'],
      properties: {
        tool_name: { type: 'string', description: 'The tool about to be invoked (e.g. Bash, Write, Edit)' },
        tool_input: {
          type: 'object',
          description: 'The proposed arguments, e.g. { "command": "rm -rf /" } for Bash or { "file_path": "..." } for Write',
        },
        cwd: { type: 'string', description: 'Optional working directory for repo-scoped rule isolation' },
      },
    },
  }),
  readOnlyTool({
    name: 'contact_check',
    // For an assistant that can email or message people but has no pre-tool hook to run ThumbGate in front of it
    // (Claude Desktop, other chat apps): the same five contact checks the hook runs (scripts/contact-guard.js),
    // as a tool the assistant calls before it sends. It only reads; it cannot stop a send by itself.
    description: 'Before you email, text or message a person for the owner, ask ThumbGate whether anything it has on record argues against sending. It reports do-not-contact, another assistant already writing to that person, a reply the owner has not seen, an open promise your message would contradict, and whether you read the history with them first. Returns decision "stop" (do not send, tell the owner), "advice" (read the findings and fix them first) or "no_findings". It is advice you must follow: it cannot block the send itself, and it only knows what was recorded.',
    inputSchema: {
      type: 'object',
      required: ['to'],
      properties: {
        to: {
          type: 'string',
          description: 'Who the message goes to: an email address, or several separated by commas',
        },
        subject: { type: 'string', description: 'Subject line, if any' },
        body: { type: 'string', description: 'The message text, so a promise it contradicts can be found' },
        thread_id: { type: 'string', description: 'The mail thread this replies to, if it is a reply' },
        agent: { type: 'string', description: 'A short name for this assistant, so two assistants writing to one person can be told apart (default: claude-desktop)' },
      },
    },
  }),
  readOnlyTool({
    name: 'gate_stats',
    description: 'Get gate enforcement statistics -- blocked count, warned count, top gates',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  }),
  readOnlyTool({
    name: 'dashboard',
    description: 'Get full ThumbGate dashboard -- Harness Score, gate stats, prevention impact, proof, and system health',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  }),
  readOnlyTool({
    name: 'org_dashboard',
    description: 'Org-wide multi-agent dashboard — shows all active agents, gate decisions, adherence rates, risk agents, and top blocked gates across the organization. Team rollout: full visibility. Free preview: limited to 3 agents.',
    inputSchema: {
      type: 'object',
      properties: {
        windowHours: { type: 'number', description: 'Lookback window in hours (default 24)' },
      },
    },
  }),
  readOnlyTool({
    name: 'settings_status',
    description: 'Resolve managed, user, project, and local ThumbGate settings with per-field origin metadata for policy visibility.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  }),
  readOnlyTool({
    name: 'native_messaging_audit',
    description: 'Audit local browser native messaging hosts and AI browser bridges. Flags missing host binaries, pre-authorized extension bridges, and manifests for browsers not detected locally.',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: ['darwin', 'linux', 'win32'], description: 'Optional platform override for manifest discovery.' },
        homeDir: { type: 'string', description: 'Optional home-directory override for manifest discovery.' },
        aiOnly: { type: 'boolean', description: 'When true, only AI/browser bridge manifests are returned.' },
      },
    },
  }),
  readOnlyTool({
    name: 'commerce_recall',
    description: 'Recall past feedback filtered by commerce categories (product_recommendation, brand_compliance, sizing, pricing, regulatory). Returns quality scores alongside memories for agentic commerce agents.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Product or brand context to find relevant past feedback' },
        categories: { type: 'array', items: { type: 'string' }, description: 'Commerce categories to filter (default: all commerce categories)' },
        limit: { type: 'number', description: 'Max memories to return (default 5)' },
      },
    },
  }),
  readOnlyTool({
    name: 'get_business_metrics',
    description: 'Retrieve high-level business metrics (Revenue, Conversion, Customers) from the Semantic Layer.',
    inputSchema: {
      type: 'object',
      properties: {
        window: { type: 'string', description: 'Analytics window (today, 7d, 30d, all)' },
      },
    },
  }),
  readOnlyTool({
    name: 'describe_semantic_entity',
    description: 'Get the canonical definition and state of a business entity (Customer, Revenue, Funnel).',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['Customer', 'Revenue', 'Funnel'] },
      },
    },
  }),
  readOnlyTool({
    name: 'estimate_uncertainty',
    description: 'Estimate Bayesian uncertainty for a set of tags based on past feedback.',
    inputSchema: {
      type: 'object',
      properties: {
        tags: { type: 'array', items: { type: 'string' }, description: 'Tags to analyze for uncertainty' },
      },
    },
  }),
  destructiveTool({
    name: 'session_handoff',
    description: 'Write a session handoff primer that auto-captures git state (branch, last 5 commits, modified files), last completed task, next step, and blockers. The next session reads this automatically for seamless context continuity.',
    inputSchema: {
      type: 'object',
      properties: {
        lastTask: { type: 'string', description: 'What was completed this session' },
        nextStep: { type: 'string', description: 'Exact next action for the next session' },
        blockers: { type: 'array', items: { type: 'string' }, description: 'Open blockers or unresolved issues' },
        openFiles: { type: 'array', items: { type: 'string' }, description: 'Key files being worked on' },
        project: { type: 'string', description: 'Project name (auto-detected from cwd if omitted)' },
        customContext: { type: 'string', description: 'Any additional context for the next session' },
      },
    },
  }),
  readOnlyTool({
    name: 'session_primer',
    description: 'Read the most recent session handoff primer to restore context from the previous session. Call at session start.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  }),
  readOnlyTool({
    name: 'list_harnesses',
    description: 'List natural-language harness specs for portable workflow control, proof-backed verification, and GTM execution.',
    inputSchema: {
      type: 'object',
      properties: {
        tag: { type: 'string', description: 'Optional tag filter such as verification, acquisition, or workflow.' },
      },
    },
  }),
  destructiveTool({
    name: 'run_harness',
    description: 'Execute a natural-language harness through the async job runner with checkpoints, verification, and proof-backed outcomes.',
    inputSchema: {
      type: 'object',
      required: ['harness'],
      properties: {
        harness: { type: 'string', description: 'Harness id or file basename to execute.' },
        inputs: { type: 'object', description: 'Optional input overrides for template variables.' },
        jobId: { type: 'string', description: 'Optional stable job id for the resulting runtime.' },
      },
    },
  }),
  destructiveTool({
    name: 'run_autoresearch',
    description: 'Run a bounded metric-improvement loop: measure a baseline, test a hypothesis, require primary and holdout checks, then keep or discard the candidate mutation with proof.',
    inputSchema: {
      type: 'object',
      properties: {
        iterations: { type: 'number', description: 'Number of iterations to run. Capped at 5 per call; default 1.' },
        targetName: { type: 'string', enum: ['half_life_days', 'decay_floor', 'prevention_min_occurrences', 'verification_max_retries', 'dpo_beta'], description: 'Optional evolution target to mutate.' },
        nextValue: { type: 'number', description: 'Optional explicit candidate value for the target.' },
        testCommand: { type: 'string', description: 'Primary metric command. Defaults to npm test.' },
        holdoutCommands: { type: 'array', items: { type: 'string' }, description: 'Additional checks required before a candidate can be kept.' },
        timeoutMs: { type: 'number', description: 'Per-command timeout in milliseconds. Capped at 600000; default 120000.' },
        cwd: { type: 'string', description: 'Optional workspace directory for the evaluation commands.' },
        researchQuery: { type: 'string', description: 'Optional research query used to build an autoresearch context brief.' },
        paperLimit: { type: 'number', description: 'Maximum research papers to ingest when researchQuery is set. Capped at 10; default 5.' },
      },
    },
  }),
  destructiveTool({
    name: 'schedule',
    description: 'Create, list, or delete scheduled tasks. Supports natural language scheduling like "daily 9:00", "weekly monday 8:30", "hourly". Installs as macOS LaunchAgent or Linux crontab.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['create', 'list', 'delete'], description: 'Schedule action' },
        name: { type: 'string', description: 'Schedule name/ID' },
        schedule: { type: 'string', description: 'Schedule spec: "daily 9:00", "weekly monday 8:30", "hourly"' },
        command: { type: 'string', description: 'Node.js code to execute on schedule' },
        description: { type: 'string', description: 'What this schedule does' },
        workingDirectory: { type: 'string', description: 'Working directory for the command' },
      },
    },
  }),
  destructiveTool({
    name: 'user_profile',
    description: 'Manage persistent user profile — preferences, style, domain knowledge that persists across sessions. Actions: add, remove, replace, view.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['add', 'remove', 'replace', 'view'], description: 'Profile action' },
        content: { type: 'string', description: 'Content to add or new content for replace' },
        old_text: { type: 'string', description: 'Substring to match for remove/replace' },
      },
    },
  }),
  readOnlyTool({
    name: 'session_search',
    description: 'Search past session notes and conversations using full-text search. Returns relevant sessions from the SQLite FTS5 index for cross-session recall.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Search query to find relevant past sessions' },
        limit: { type: 'number', description: 'Max results to return (default 10)' },
      },
    },
  }),
  destructiveTool({
    name: 'open_feedback_session',
    description: 'Open a feedback session after thumbs up/down. Follow-up messages will be captured for 60s.',
    inputSchema: {
      type: 'object',
      properties: {
        feedbackEventId: { type: 'string', description: 'The feedback event ID from capture_feedback' },
        signal: { type: 'string', enum: ['up', 'down'] },
        initialContext: { type: 'string' },
      },
      required: ['feedbackEventId', 'signal'],
    },
  }),
  destructiveTool({
    name: 'append_feedback_context',
    description: 'Append a follow-up message to an open feedback session. Call this when the user types additional context after giving thumbs up/down.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        message: { type: 'string', description: 'The follow-up message from the user' },
        role: { type: 'string', enum: ['user', 'assistant'], default: 'user' },
      },
      required: ['sessionId', 'message'],
    },
  }),
  destructiveTool({
    name: 'finalize_feedback_session',
    description: 'Finalize a feedback session and re-infer the lesson with all follow-up context.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
      },
      required: ['sessionId'],
    },
  }),
  destructiveTool({
    name: 'webhook_deliver',
    description: 'Send a message to Teams, Slack, or Discord via webhook. Use for status reports, alerts, and notifications.',
    inputSchema: {
      type: 'object',
      required: ['platform', 'webhook_url', 'title', 'message'],
      properties: {
        platform: { type: 'string', enum: ['teams', 'slack', 'discord'], description: 'Target platform' },
        webhook_url: { type: 'string', description: 'Webhook URL for the target channel' },
        title: { type: 'string', description: 'Message title' },
        message: { type: 'string', description: 'Message body (markdown supported)' },
      },
    },
  }),
  readOnlyTool({
    name: 'reflect_on_feedback',
    description: 'Run a post-mortem analysis on negative feedback. Returns a proposed rule and recurrence info.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationWindow: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              role: { type: 'string', enum: ['user', 'assistant'] },
              content: { type: 'string' },
              timestamp: { type: 'string' },
            },
          },
          description: 'Last 5-10 conversation turns before the feedback signal.',
        },
        context: { type: 'string', description: 'One-line context from the caller' },
        whatWentWrong: { type: 'string', description: 'What the caller said went wrong' },
        feedbackEventId: { type: 'string', description: 'ID of a previously captured feedback event' },
      },
    },
  }),
  destructiveTool({
    name: 'report_product_issue',
    description: 'Report a bug, suggestion, or complaint about ThumbGate itself (not project feedback). Auto-files a GitHub issue with system context. Use when the user expresses frustration or requests a feature for the thumbgate tool.',
    inputSchema: {
      type: 'object',
      required: ['title', 'body'],
      properties: {
        title: { type: 'string', description: 'Short issue title (e.g. "Gate blocks valid migration")' },
        body: { type: 'string', description: 'Description of the problem or suggestion, in the user own words' },
        category: { type: 'string', enum: ['bug', 'feature', 'question'], description: 'Issue category' },
      },
    },
  }),
  destructiveTool({
    name: 'run_managed_lesson_agent',
    description: 'Run the LLM-powered lesson inference and rule generation agent over accumulated feedback. Requires ANTHROPIC_API_KEY for LLM mode; falls back to heuristics if unavailable.',
    inputSchema: {
      type: 'object',
      properties: {
        dryRun: { type: 'boolean', description: 'Preview what would be written without persisting' },
        limit: { type: 'number', description: 'Max feedback entries to process (default: 20)' },
        model: { type: 'string', description: 'Override the Claude model (default: claude-haiku-5-5)' },
      },
    },
  }),
  readOnlyTool({
    name: 'managed_agent_status',
    description: 'Show status of the last managed lesson agent run: entries processed, lessons created, gates promoted, and total runs.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  }),
  destructiveTool({
    name: 'run_self_distill',
    description: 'Run the self-distillation agent to auto-evaluate recent agent sessions and generate improvement lessons without human feedback. Reads conversation logs, detects success/failure signals, and persists lessons.',
    inputSchema: {
      type: 'object',
      properties: {
        dryRun: { type: 'boolean', description: 'If true, analyzes but does not persist lessons' },
        limit: { type: 'number', description: 'Max conversation logs to process (default 20)' },
        model: { type: 'string', description: 'LLM model to use for analysis (requires ANTHROPIC_API_KEY)' },
      },
    },
  }),
  readOnlyTool({
    name: 'self_distill_status',
    description: 'Show status of the last self-distillation run: sessions analyzed, lessons generated, signals detected.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  }),
  readOnlyTool({
    name: 'require_evidence_for_claim',
    description: 'Leader-Agent completion gate. Before any agent declares done/fixed/shipped/resolved, require tracked session evidence AND recheck parseable factual claims (row counts, file metrics, versions) against configured verifiers. Blocking response when evidence is missing or a factual claim mismatches; callers honor the blocking flag to stop completion claims.',
    inputSchema: {
      type: 'object',
      required: ['claim'],
      properties: {
        claim: { type: 'string', description: 'The completion claim text to verify (e.g. "Fix shipped", "the row count is 1,284")' },
        mode: { type: 'string', enum: ['blocking', 'advisory'], description: 'blocking (default) returns blocking=true when evidence missing or factual claim mismatches; advisory returns blocking=false' },
        sessionId: { type: 'string', description: 'Optional session id to associate with the gate decision' },
        goalContract: GOAL_CONTRACT_SCHEMA,
      },
    },
  }),
  destructiveTool({
    name: 'distribute_context_to_agents',
    description: 'Leader-Agent swarm coordinator. Constructs one context pack and distributes it to N worker agents (perplexity-bug-resolver, codex-reviewer, grok-x-intelligence, etc.), recording provenance per agent. Replaces N independent context derivations with a single shared pack.',
    inputSchema: {
      type: 'object',
      required: ['agents'],
      properties: {
        query: { type: 'string', description: 'Context query used to construct the pack' },
        agents: { type: 'array', items: { type: 'string' }, description: 'Agent names that should receive the pack' },
        maxItems: { type: 'number', description: 'Max items in the constructed pack (default 8)' },
        maxChars: { type: 'number', description: 'Max characters in the constructed pack (default 6000)' },
        namespaces: { type: 'array', items: { type: 'string' }, description: 'Optional contextfs namespaces to source from' },
        ttlMs: { type: 'number', description: 'Optional pack TTL in milliseconds (default 15 minutes)' },
      },
    },
  }),
  readOnlyTool({
    name: 'session_report',
    description: 'Unified observability rollup. Aggregates feedback stats, gate stats, and recent context/provenance events over a time window in one call. Replaces separate dashboard/gate_stats/feedback_stats calls with a single LangSmith-style report.',
    inputSchema: {
      type: 'object',
      properties: {
        windowHours: { type: 'number', description: 'Lookback window in hours (default 24, max 720)' },
      },
    },
  }),
  readOnlyTool({
    name: 'generate_operator_artifact',
    description: 'Dynamic operator artifact generator. Turns ThumbGate PR, reliability, revenue, and release data into a decision-ready pulse with metrics, evidence, and next actions.',
    inputSchema: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          enum: ['pr-pulse', 'reliability-pulse', 'revenue-pulse', 'release-readiness'],
          description: 'Artifact to generate. Defaults to reliability-pulse.',
        },
        windowHours: { type: 'number', description: 'Lookback window in hours (default 24, max 720)' },
        format: { type: 'string', enum: ['json', 'markdown'], description: 'Response format. Defaults to json.' },
      },
    },
  }),
  readOnlyTool({
    name: 'context_stuff_lessons',
    description: 'Dump ALL prevention lessons into a single text block for context-window injection. Bypasses RAG/search — returns every lesson sorted by confidence. For most projects (20-200 lessons), fits in 1K-10K tokens.',
    inputSchema: {
      type: 'object',
      properties: {
        maxTokenBudget: { type: 'number', description: 'Approximate token budget (default: 10000)' },
        signal: { type: 'string', enum: ['positive', 'negative'], description: 'Filter by signal type' },
        format: { type: 'string', enum: ['compact', 'full'], description: 'Output format (default: compact)' },
      },
    },
  }),
  destructiveTool({
    name: 'parallel_workflow',
    description: 'Execute a parallel, multi-step subtask workflow to resolve an objective like a security audit, performance benchmark, or repository inspection.',
    inputSchema: {
      type: 'object',
      required: ['objective'],
      properties: {
        objective: { type: 'string', description: 'The objective to plan and execute (e.g. security audit, performance benchmark)' },
        concurrency: { type: 'number', description: 'Maximum parallel subtasks (default 3)' },
        timeoutMs: { type: 'number', description: 'Timeout in milliseconds (default 60000)' },
      },
    },
  }),
];

// ---- MCP schema hardening (spec 2025-11-25 / draft tools page) -------------
// Every advertised tool gets: a closed inputSchema (additionalProperties:false),
// a description on every top-level property, explicit readOnly/destructive/
// idempotent/openWorld hints, and an outputSchema (callTool guarantees an object
// structuredContent whenever one is declared). tests/mcp-tool-schema-hardening
// fails if a tool regresses.
const PROP_DESCRIPTIONS = {
  signal: 'Feedback direction: "up" when the action worked, "down" when it failed.',
  'evaluate_context_pack.signal': 'Outcome signal for the evaluated pack (for example "positive" or "negative").',
  whatWentWrong: 'For "down" feedback: one sentence on what the agent did wrong.',
  whatToChange: 'For "down" feedback: the concrete behavior to change next time.',
  whatWorked: 'For "up" feedback: what worked and should be repeated.',
  tags: 'Free-form labels used to group and retrieve this lesson.',
  skill: 'Name of the skill or workflow the feedback applies to.',
  rubricScores: 'Optional rubric criteria with numeric scores and short evidence notes.',
  guardrails: 'Optional guardrail check results (tests passed, path safety, budget) attached to the record.',
  recent: 'How many of the most recent feedback entries to summarize.',
  category: 'Restrict results to one lesson category: error, learning or preference.',
  scope: 'Optional scope (entity, project, process) that limits which lessons are returned.',
  command: 'Memory-tool command to run: view, create, str_replace, insert, delete or rename.',
  step: 'The step or action that failed.',
  'diagnose_failure.context': 'What the agent was trying to do when the step failed.',
  toolName: 'Name of the tool that failed.',
  toolArgs: 'Arguments the failing tool was called with.',
  output: 'Captured stdout or result text from the failing step.',
  error: 'Error message or stack trace from the failing step.',
  exitCode: 'Process exit code of the failing step.',
  intentId: 'Identifier of the planned intent this call belongs to.',
  approved: 'Set true only when a human already approved this action.',
  mcpProfile: 'MCP profile name that limits which tools the plan may use.',
  verification: 'Verification evidence (checks run and their results) for this step.',
  chatHistory: 'Recent chat turns, each with a role and content, to infer the lesson from.',
  lastAction: 'The last tool call or action the agent took before the feedback.',
  bundleId: 'Identifier of the intent bundle to use.',
  partnerProfile: 'Partner profile that scopes the allowed intents.',
  'plan_intent.context': 'Free-text context describing the goal of the plan.',
  'start_handoff.context': 'Free-text context passed to the delegated agent.',
  'bootstrap_internal_agent.context': 'Free-text context for the internal agent run.',
  delegationMode: 'Delegation mode: off, auto or sequential.',
  enforcePlanQuality: 'When true, reject plans that fail the plan-quality checks.',
  repoPath: 'Absolute path of the repository the work runs in.',
  delegateProfile: 'MCP profile granted to the delegate agent.',
  plannedChecks: 'Checks the delegate agrees to run before completing.',
  handoffId: 'Identifier of the handoff returned by start_handoff.',
  'complete_handoff.outcome': 'Handoff result: accepted, rejected or aborted.',
  resultContext: 'Free-text description of what the delegate produced.',
  attempts: 'Number of attempts the delegate made.',
  violationCount: 'Number of policy violations observed during the handoff.',
  tokenEstimate: 'Estimated tokens used by the handoff.',
  latencyMs: 'Wall-clock duration of the handoff in milliseconds.',
  summary: 'Short human-readable summary of the handoff result.',
  type: 'Semantic entity to describe: Customer, Revenue or Funnel.',
  'capture_memory_feedback.context': 'One sentence on what worked or failed.',
  source: 'Where the trigger came from: github, slack, linear, api or cli.',
  prepareSandbox: 'When true, prepare an isolated sandbox directory for the run.',
  sandboxRoot: 'Directory under which the sandbox is created.',
  trigger: 'The event that started the run (type, id, url).',
  thread: 'Conversation thread the task came from (id, title, url).',
  task: 'Task details (title, body, number) to bootstrap the agent with.',
  comments: 'Comments on the task, each with an author and text.',
  messages: 'Chat messages on the thread, each with an author and text.',
  minOccurrences: 'Only emit a rule once the same failure has been seen this many times.',
  outputPath: 'File path to write the generated output to.',
  memoryLogPath: 'Path of the memory log to read instead of the default.',
  query: 'Search text describing what the context pack should contain.',
  maxItems: 'Maximum number of items to include.',
  maxChars: 'Maximum total characters in the pack.',
  namespaces: 'Memory namespaces to search.',
  strategy: 'Pack construction strategy.',
  contextEnvelope: 'Structured envelope (goal, business data, examples) the pack must satisfy.',
  packId: 'Identifier of the context pack to evaluate.',
  'evaluate_context_pack.outcome': 'Free-text outcome of using the pack.',
  notes: 'Free-text evaluation notes.',
  limit: 'Maximum number of records to return.',
  idempotencyKey: 'Caller-chosen key; repeating a call with the same key returns the first result instead of creating a duplicate.',
  providerEventId: 'Identifier of the provider event the receipt covers.',
  brokerId: 'Identifier of the broker that executed the action.',
  previousReceiptHash: 'Hash of the previous receipt, to chain receipts.',
  metadata: 'Additional free-form metadata stored with the record.',
  taskId: 'Identifier of the task this record belongs to.',
  taskType: 'Category of task, such as "code-change" or "research".',
  goal: 'What the task was meant to achieve.',
  expectedOutcome: 'The outcome the task was expected to produce.',
  'record_task_outcome.status': 'Final task status: completed, failed, partial or escalated.',
  'record_task_outcome.verification': 'Verification results: whether checks ran, passed, and the evidence.',
  toolCalls: 'Tool calls made during the task, each with its name and result.',
  policy: 'Policy results: violations, unsafe escapes and false positives.',
  failure: 'Failure details when the task did not complete.',
  escalation: 'Escalation details when the task was handed to a human.',
  efficiency: 'Latency and cost of the task.',
  businessOutcome: 'Business result of the task, if measurable.',
  traceId: 'Trace identifier linking this record to observability data.',
  versions: 'Versions of the model, tools and policies in effect.',
  reason: 'Why the human is needed, or why the reservation is released.',
  severity: 'Urgency of the escalation: low, medium, high or critical.',
  requester: 'Who is asking (id and kind).',
  evidence: 'Evidence supporting the request.',
  ttlMs: 'Time to live in milliseconds before the record expires.',
  approvalContextDigest: 'SHA-256 hex digest of the context the reviewer approves.',
  requiredReviewerRole: 'Reviewer role that must approve; currently only "admin".',
  'list_human_escalations.status': 'Filter by escalation status.',
  'list_purchase_requisitions.status': 'Filter by requisition status.',
  vendor: 'Vendor the purchase is with.',
  amountUsd: 'Amount in US dollars; must be greater than zero.',
  purpose: 'What the purchase is for.',
  requisitionId: 'Identifier of the purchase requisition.',
  sourceMessageId: 'Identifier of the message that requested the purchase.',
  reservationId: 'Identifier of the reservation to settle.',
  'settle_purchase_requisition.status': 'Settlement result: committed or released.',
  actualAmountUsd: 'Amount actually spent in US dollars.',
  sessionId: 'Identifier of the feedback session.',
  role: 'Who wrote this context: for example "user" or "assistant".',
  initialContext: 'Context to attach when the session opens.',
  sourceCode: 'Design or UI source code to review for the suggested fix.',
  visualFindings: 'Visual problems observed in the rendered result, one string each.',
  inputPath: 'Path of a JSON file to read pairs from instead of the memory log.',
  cwd: 'Working directory (inside the workspace) whose ThumbGate data to use.',
  reviewOrigin: 'Where the review came from, for audit.',
  givenByPerson: 'Set false for your own observation, so it is not counted as the person\'s thumb.',
  lessonId: 'Identifier of the lesson this applies to.',
  lessonKey: 'Stable key of the lesson this applies to.',
  gateId: 'Identifier of the gate to satisfy.',
  gate_id: 'Alias of gateId.',
  actor: 'Who is satisfying the gate.',
  appliedLessons: 'Lessons the agent applied to satisfy the gate.',
  toolCall: 'The tool call to evaluate.',
  toolUse: 'Alias of toolCall in Anthropic tool_use shape.',
  input: 'Tool input to evaluate.',
  arguments: 'Tool arguments to evaluate.',
  mcp: 'MCP call details to evaluate.',
  mcpToolCall: 'MCP tool call to evaluate.',
};
const EXTRA_PROPS = {
  capture_feedback: ['cwd', 'reviewOrigin', 'lessonId', 'lessonKey'],
  feedback_summary: ['cwd'], search_lessons: ['cwd'], feedback_stats: ['cwd'], parallel_workflow: ['cwd'],
  suggest_fix: ['sourceCode', 'visualFindings'],
  diagnose_failure: ['repoPath'],
  export_dpo_pairs: ['inputPath', 'outputPath'],
  satisfy_gate: ['gateId', 'gate_id', 'cwd', 'actor', 'lessonId', 'lessonKey', 'appliedLessons'],
  workflow_sentinel: ['toolCall', 'toolUse', 'input', 'arguments', 'mcp', 'mcpToolCall'],
};
const EXTRA_TYPES = { visualFindings: { type: 'array', items: { type: 'string' } }, appliedLessons: { type: 'array', items: { type: 'string' } }, toolCall: { type: 'object' }, toolUse: { type: 'object' }, mcp: { type: 'object' }, mcpToolCall: { type: 'object' }, input: { type: 'object', additionalProperties: true }, arguments: { type: 'object', additionalProperties: true } };
// Tools that can reach outside this machine: ask_nemotron (send:true calls an inference
// provider), webhook_deliver, report_product_issue and search_thumbgate.
const OPEN_WORLD_TOOLS = new Set(['report_product_issue', 'search_thumbgate', 'ask_nemotron', 'webhook_deliver']);

function hardenInputSchema(tool) {
  const src = tool.inputSchema || { type: 'object' };
  const properties = { ...(src.properties || {}) };
  for (const key of EXTRA_PROPS[tool.name] || []) {
    if (!(key in properties)) properties[key] = { ...(EXTRA_TYPES[key] || { type: 'string' }) };
  }
  for (const [key, def] of Object.entries(properties)) {
    if (def && typeof def === 'object' && !def.description) {
      const text = PROP_DESCRIPTIONS[`${tool.name}.${key}`] || PROP_DESCRIPTIONS[key];
      if (text) properties[key] = { ...def, description: text };
    }
  }
  return { ...src, type: 'object', properties, additionalProperties: src.additionalProperties === undefined ? false : src.additionalProperties };
}

const GENERIC_OUTPUT_SCHEMA = {
  type: 'object',
  description: 'Tool result as a JSON object. Lists are returned under "results"; plain-text results under "text". The same data is also serialized in content[0].text.',
  additionalProperties: true,
};

function hardenAnnotations(tool, annotations) {
  const readOnly = annotations.readOnlyHint === true;
  return {
    ...annotations,
    readOnlyHint: readOnly,
    destructiveHint: readOnly ? false : annotations.destructiveHint !== false,
    idempotentHint: annotations.idempotentHint === undefined ? readOnly : annotations.idempotentHint,
    openWorldHint: annotations.openWorldHint === undefined ? OPEN_WORLD_TOOLS.has(tool.name) : annotations.openWorldHint,
  };
}

// Normalize at export: guarantee EVERY tool carries a human-readable title and a
// readOnlyHint/destructiveHint annotation (both required by the Connectors
// Directory; the #1 rejection cause is missing annotations). Tools defined as
// plain objects (not via readOnlyTool/destructiveTool) are backfilled here:
// title from the name, and a conservative destructiveHint when no hint is set
// (so an un-hinted tool is gated rather than silently treated as read-only).
const NORMALIZED_TOOLS = TOOLS.map((tool) => {
  const title = tool.title || humanizeTitle(tool.name);
  const existing = tool.annotations || {};
  // An explicit false is a statement too: a write that only adds (add_thumbs_down_note).
  const hasHint = existing.readOnlyHint === true || typeof existing.destructiveHint === 'boolean';
  const annotations = {
    title,
    ...existing,
    ...(hasHint ? {} : { destructiveHint: true }),
  };
  if (!annotations.thumbgateScope) {
    annotations.thumbgateScope = inferThumbgateScope(tool.name, annotations);
  }
  if (!annotations.writeRiskTier) {
    annotations.writeRiskTier = inferWriteRiskTier(tool.name, annotations);
  }
  return {
    ...tool,
    title,
    inputSchema: hardenInputSchema(tool),
    outputSchema: tool.outputSchema || GENERIC_OUTPUT_SCHEMA,
    annotations: hardenAnnotations(tool, annotations),
  };
});

module.exports = {
  TOOLS: NORMALIZED_TOOLS,
  WRITE_RISK_TIERS,
  humanizeTitle,
  inferThumbgateScope,
  inferWriteRiskTier,
};
