# pythonChat — FOCI Risk Assessment Demo

> **Demonstration purposes only.** This project is a learning sample showing how to build a FOCI (Foreign Ownership, Control, or Influence) risk assessment tool using the Microsoft Agent Framework's Magentic orchestration, Azure OpenAI, Azure AI Foundry, and SEC EDGAR. It is not intended for production use — there is no rate limiting and conversation state is held in memory only.

A local chat app — FastAPI backend + Angular UI — that performs **FOCI risk assessments** using the **Microsoft Agent Framework** Magentic orchestrator. A manager agent plans a structured assessment, delegates to specialist agents (web research, SEC EDGAR ownership lookup, code assistance), and synthesises a final FOCI risk report with a risk level and NISPOM mitigation recommendation. Users approve (or revise) the plan before execution begins.

---

## Table of Contents

1. [Architecture overview](#architecture-overview)
2. [How Magentic works](#how-magentic-works)
3. [Live status visibility](#live-status-visibility)
4. [SSE event reference](#sse-event-reference)
5. [Authentication](#authentication)
6. [Project structure](#project-structure)
7. [Prerequisites](#prerequisites)
8. [Configuration](#configuration)
9. [First-time setup](#first-time-setup)
10. [Starting the app](#starting-the-app)

---

## Architecture overview

```
Browser tab (Angular)
  │  POST /chat  { message, thread_id }             ← start a new task
  │  POST /chat/review  { request_id, action }      ← approve or revise plan
  ▼
FastAPI  (uvicorn, port 8000)
  │
  ├─ SessionState (keyed by oid:thread_id)
  │    ├─ web_agent    (WebResearcher)
  │    ├─ code_agent   (DiagramAssistant)
  │    ├─ edgar_agent  (OwnershipResearcher)
  │    └─ manager_agent (MagenticManager / FOCI Coordinator) ← _InstrumentedManagerAgent
  │
  └─ Magentic Workflow (fresh per request)
       │
       ├─ MagenticOrchestrator
       │    ├─ StandardMagenticManager  → Azure OpenAI (FOCI planning + coordination)
      │    ├─ WebResearcher            → tool: search_foci(), search_web()
      │    │    └─ AzureAIAgentClient  → Foundry agents (authoritative + Bing-grounded)
      │    ├─ DiagramAssistant         → tool: get_code_snippet()
      │    │    └─ AzureAIAgentClient  → Foundry agent (code_interpreter)
       │    └─ OwnershipResearcher      → tool: lookup_company_ownership()
       │         └─ edgartools          → SEC EDGAR (SC 13D/G, DEF 14A)
       │
       └─ ResponseStream → SSE → Angular

All Azure calls use a single DefaultAzureCredential singleton. No API keys.
```

---

## How Magentic works

Magentic is a multi-agent orchestration pattern. Each request goes through two loops:

### Outer loop (planning)
1. `StandardMagenticManager.plan()` makes **two LLM calls** to produce a task ledger:
   - **Facts call** — gathers known facts about the task
   - **Plan call** — writes a step-by-step plan referencing the available agents
2. The plan is emitted as a `PLAN_CREATED` event
3. With `enable_plan_review=True`, execution pauses and the plan is sent to the user as a `plan_review` SSE event
4. The user approves (or sends revision feedback via `POST /chat/review`)
5. If approved, execution enters the inner loop. If revised, the manager replans.

### Inner loop (execution)
Each round:
1. `StandardMagenticManager.create_progress_ledger()` — one LLM call to evaluate progress and decide who speaks next (`MagenticProgressLedger`)
2. The selected agent (`WebResearcher`, `DiagramAssistant`, or `OwnershipResearcher`) is invoked; it calls its tool and streams output
3. The output is broadcast to all participants for context
4. If stalling is detected after `max_stall_count` rounds, the manager replans
5. When `is_request_satisfied` is true, `prepare_final_answer()` synthesises the final reply

### Key builder settings

```python
MagenticBuilder(
    participants=[web_agent, code_agent, edgar_agent],
    manager_agent=manager_agent,        # wrapped by _InstrumentedManagerAgent
    enable_plan_review=True,            # pause for human approval after planning
    max_round_count=20,                 # individual agent turns (safety ceiling)
    max_stall_count=5,                  # rounds with no progress before replanning
    max_reset_count=3,                  # full replan cycles before giving up
)
```

### Session vs workflow lifetime

| Object | Created | Lifetime |
|---|---|---|
| `SessionState` (agents) | Once per `oid:thread_id` | Survives across turns — gives the manager continuity |
| Workflow | Fresh per `/chat` request | Discarded after completion or plan abandonment |
| `_InstrumentedManagerAgent` | Fresh per workflow | Same lifetime as the workflow; resets call counter |

---

## Live status visibility

The planning phase involves multiple silent LLM calls. To give users real-time feedback, `_InstrumentedManagerAgent` wraps the manager's underlying agent. Each call to `run()` pushes a labeled status update into an `asyncio.Queue` before the LLM call fires.

The SSE stream loop uses `asyncio.wait(..., timeout=0.05)` to poll the queue every 50 ms, so status messages reach the client during the otherwise-invisible planning gap.

| Manager method | LLM call # | Status shown |
|---|---|---|
| `plan()` | 1 | 🔍 Gathering facts about your request… |
| `plan()` | 2 | 📋 Creating a step-by-step plan… |
| `replan()` | 3 | 🔄 Updating facts based on feedback… |
| `replan()` | 4 | 📋 Revising the plan… |
| `create_progress_ledger()` / others | 5+ | ⚙️ Evaluating progress… |

The `status_queue` is stored in `PendingReview` so the same instrumented agent continues emitting status updates through the post-approval continuation run.

---

## SSE event reference

All events are `data: <JSON>\n\n` lines on the SSE stream.

| `type` | When emitted | Key fields |
|---|---|---|
| `status` | Planning phase (instrumented calls), round start, agent invocation | `text` |
| `orchestrator` | Plan created or replanned | `event` (`plan_created`\|`replanned`), `text` (plan markdown) |
| `progress` | After each inner-loop progress ledger | `next_speaker`, `instruction`, `is_satisfied`, `is_in_loop`, `is_progressing`, `stall_reason` |
| `agent_output` | Agent streaming tokens | `executor_id`, `text`, `new_speaker` (bool — true on first chunk) |
| `plan_review` | Plan ready for human approval | `request_id`, `plan` (markdown), `current_progress` |
| `complete` | Workflow finished | `reply` (final markdown answer) |
| `error` | Unhandled exception | `detail` |

### Plan review flow

```
SSE: plan_review { request_id, plan }
  → Angular shows plan review panel
  → User clicks Approve:
      POST /chat/review { request_id, action: "approve" }
      → new SSE stream with continuation events → complete
  → User clicks Revise:
      POST /chat/review { request_id, action: "revise", feedback: "…" }
      → SSE: orchestrator/replanned → SSE: plan_review (revised plan) → …
```

### Foundry tool calls — fresh-per-invocation pattern

```python
# ✅ Correct — fresh agent per call; each gets its own isolated Foundry thread
async def search_web(query: str) -> str:
    result = await _foundry_client.as_agent().run(query)
    return _extract_text(result)

# ❌ Wrong — singleton agent reuses one thread; duplicate messages accumulate
_foundry_agent = _foundry_client.as_agent()   # don't do this
```

---

## Authentication

Two distinct mechanisms protect different surfaces.

### 1. Azure service auth — `DefaultAzureCredential`

All calls to Azure OpenAI and Azure AI Foundry use a single async `DefaultAzureCredential`. No API keys; picks up your `az login` session automatically.

### 2. User auth — Microsoft Entra ID (MSAL + JWT)

Angular uses MSAL PKCE (Authorization Code + PKCE) to sign users in. Every request to FastAPI carries a Bearer JWT. FastAPI validates it with `fastapi-azure-auth`.

Sessions are keyed by `oid:thread_id` — the user's Entra Object ID plus a per-tab UUID — so one user's conversation is never accessible by another user.

#### App registrations required

| Registration | Purpose | Platform type |
|---|---|---|
| **Backend API** | Exposes `user_impersonation` scope; validates tokens | — (no platform) |
| **Frontend SPA** | Acquires tokens via PKCE; delegates to API scope | Single-page application |

#### Backend API registration

1. **App registrations → New registration** — single tenant, no redirect URI
2. **Expose an API → Application ID URI**: `api://<Application (client) ID>`
3. Add scope `user_impersonation`
4. **Manifest** — set `"requestedAccessTokenVersion": 2` inside the `api` object

   > **Critical.** Without v2, Entra issues v1.0 tokens (issuer `https://sts.windows.net/…`). `fastapi-azure-auth` validates against the v2.0 OIDC endpoint, causing 401 on every request.

#### Frontend SPA registration

1. **New registration** — single tenant, platform: **Single-page application**, redirect URI: `http://localhost:4200`
2. **API permissions → My APIs** — add `user_impersonation` from the backend registration
3. Grant admin consent

#### Configuration values

**`.env`** (backend):
```dotenv
AZURE_TENANT_ID=<your-tenant-id>
AZURE_API_CLIENT_ID=<backend-api-client-id>
```

**`frontend/src/environments/environment.ts`**:
```typescript
export const environment = {
  production: false,
  msalConfig: {
    auth: {
      clientId: '<spa-client-id>',
      authority: 'https://login.microsoftonline.com/<tenant-id>',
      redirectUri: 'http://localhost:4200',
    },
  },
  apiConfig: {
    scopes: ['api://<backend-api-client-id>/user_impersonation'],
    uri: 'http://localhost:8000',
  },
};
```

---

## Project structure

```
pythonChat/
├── .env                          # secrets / config (gitignored)
├── .env.example                  # template — copy to .env and fill in values
├── requirements.txt
├── backend/
│   └── main.py                   # FastAPI app — all Magentic orchestration logic
└── frontend/                     # Angular 19 standalone SPA
    └── src/
        ├── environments/
        │   ├── environment.ts         # dev MSAL + API config
        │   └── environment.prod.ts    # prod placeholders
        └── app/
            ├── msal.config.ts         # MSAL factory functions
            ├── app.config.ts          # Angular providers (MSAL, HttpClient, Markdown)
            ├── app.component.ts       # Auth gate (sign-in screen vs chat)
            ├── chat/
            │   ├── chat.component.ts  # SSE handling, plan review HITL, state
            │   ├── chat.component.html
            │   └── chat.component.css
            └── services/
                └── chat.service.ts    # SSE stream + review API calls
```

---

## Prerequisites

- Python 3.10+
- Node.js 18+ and Angular CLI (`npm install -g @angular/cli`)
- Azure CLI logged in (`az login`)
- An Azure OpenAI resource with a GPT-4o (or equivalent) chat deployment
- Two Azure AI Foundry agents already deployed (web search / Bing-grounded, code generation)
- Two Microsoft Entra ID app registrations — see [Authentication](#authentication)

---

## Configuration

Copy `.env.example` to `.env` and fill in your values:

```dotenv
# Azure OpenAI
AZURE_OPENAI_ENDPOINT=https://<your-resource>.openai.azure.com/
AZURE_OPENAI_CHAT_DEPLOYMENT_NAME=gpt-4o
AZURE_OPENAI_API_VERSION=2025-01-01-preview

# Azure AI Foundry
AZURE_AI_PROJECT_ENDPOINT=https://<resource>.services.ai.azure.com/api/projects/<project>
AZURE_AI_WEB_AGENT_ID=asst_<bing-grounded-agent-id>
AZURE_AI_DIAGRAM_AGENT_ID=asst_<diagram-agent-id>
AZURE_AI_FOCI_AGENT_ID=asst_<authoritative-search-agent-id>

# Entra ID — backend JWT validation
AZURE_TENANT_ID=<your-tenant-id>
AZURE_API_CLIENT_ID=<backend-api-client-id>

# Optional
LOG_LEVEL=DEBUG          # WARNING by default; DEBUG shows per-round agent activity
CORS_ORIGINS=http://localhost:4200   # comma-separated for multiple origins

# SEC EDGAR identity — required by sec.gov fair-access policy
# Format: "Organization Name contact@yourdomain.com"
EDGAR_IDENTITY=Your Org Name contact@yourdomain.com
```

Also update `frontend/src/environments/environment.ts` — see [Authentication](#authentication).

> **`EDGAR_IDENTITY`** is required by SEC EDGAR's [fair-access policy](https://www.sec.gov/os/accessing-edgar-data). Use a real contact address so the SEC can reach you if your usage pattern needs attention. A default placeholder is used if the variable is omitted, which is fine for local testing.

---

## First-time setup

```powershell
# Python — --pre required while agent-framework is in preview
cd path/to/pythonChat
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt --pre

# Angular
cd frontend
npm install
cd ..
```

---

## Starting the app

Open **two terminals**.

**Terminal 1 — Backend**
```powershell
cd path/to/pythonChat
.venv\Scripts\Activate.ps1
cd backend
uvicorn main:app --reload
```
Backend at `http://localhost:8000`. Check: `curl http://localhost:8000/health`

**Terminal 2 — Frontend**
```powershell
cd path/to/pythonChat/frontend
ng serve
```
Frontend at `http://localhost:4200`.

---

## Notes

- Conversation history resets when the backend restarts (in-memory only).
- The `opentelemetry-semantic-conventions-ai` package is pinned to `0.4.13` — version `0.4.14` removed `SpanAttributes.LLM_SYSTEM` which the agent framework depends on at import time.
- `_InstrumentedManagerAgent` intercepts calls by position (call #1 = facts, #2 = plan, etc.). If a future agent-framework version changes the call order inside `plan()` or `replan()`, the labels may need updating.
- `lookup_company_ownership` runs `edgartools` synchronously via `asyncio.to_thread` so it does not block the FastAPI event loop. It pulls SC 13D (>5% control-intent stakes), SC 13G (>5% passive holders), and DEF 14A (board composition) from SEC EDGAR.
- FOCI risk levels (None / Low / Moderate / High) and mitigation recommendations (Board Resolution, SCA, SSA, Proxy Agreement, Voting Trust) produced by this tool are AI-generated and **must be reviewed by a qualified Facility Security Officer (FSO) or legal counsel** before any action is taken.


