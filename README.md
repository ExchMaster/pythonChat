# pythonChat

> **Demonstration purposes only.** This project is a learning sample showing how to build a local chat app with the Microsoft Agent Framework, Azure OpenAI, and Azure AI Foundry. It is not intended for production use — there is no authentication, no rate limiting, and conversation history is held in memory only.

A minimal local chat app — FastAPI backend + Angular UI — powered by Azure OpenAI and Azure AI Foundry via the **Microsoft Agent Framework** (`agent-framework 1.0.0rc1`).

---

## Table of Contents

1. [Architecture overview](#architecture-overview)
2. [Key classes and patterns](#key-classes-and-patterns)
   - [AzureOpenAIChatClient](#azureopenaichatclient)
   - [Agent](#agent)
   - [AgentSession — per-tab conversation memory](#agentsession--per-tab-conversation-memory)
   - [InMemoryHistoryProvider](#inmemoryhistoryprovider)
   - [BaseContextProvider and PruningProvider](#basecontextprovider-and-pruningprovider)
   - [Tools — wrapping Python functions as agent capabilities](#tools--wrapping-python-functions-as-agent-capabilities)
   - [AzureAIAgentClient — Foundry agent integration](#azureaiagentclient--foundry-agent-integration)
3. [Authentication](#authentication)
4. [Frontend — Angular session pattern](#frontend--angular-session-pattern)
5. [Project structure](#project-structure)
6. [Prerequisites](#prerequisites)
7. [Configuration](#configuration)
8. [First-time setup](#first-time-setup)
9. [Starting the app](#starting-the-app)

---

## Architecture overview

```
Browser tab (Angular)
  │  POST /chat  { message, thread_id }
  ▼
FastAPI  (uvicorn, port 8000)
  │
  ├─ AgentSession (keyed by thread_id)   ← per-tab conversation state
  │
  └─ Agent (singleton)
       │  client: AzureOpenAIChatClient  ← Azure OpenAI (GPT)
       │
       ├─ tool: search_web()
       │    └─ AzureAIAgentClient → Foundry agent (Bing-grounded)
       │
       ├─ tool: get_code_snippet()
       │    └─ AzureAIAgentClient → Foundry agent (code generation)
       │
       └─ context_providers:
            ├─ InMemoryHistoryProvider   ← stores turn history
            └─ PruningProvider           ← caps history at 20 messages
```

All Azure calls are authenticated with a single `DefaultAzureCredential` singleton (no API keys).

---

## Key classes and patterns

### AzureOpenAIChatClient

```python
from agent_framework.azure import AzureOpenAIChatClient

_openai_client = AzureOpenAIChatClient(
    endpoint=os.environ["AZURE_OPENAI_ENDPOINT"],
    deployment_name=os.environ["AZURE_OPENAI_CHAT_DEPLOYMENT_NAME"],
    api_version=os.getenv("AZURE_OPENAI_API_VERSION", "2025-01-01-preview"),
    credential=_credential,           # async DefaultAzureCredential
)
```

`AzureOpenAIChatClient` is the Agent Framework's wrapper around the Azure OpenAI chat completions API. Passing `credential` instead of an API key means the client uses `DefaultAzureCredential` — no secrets in code or config files. This client is **stateless** and created once at module level; all state lives in `AgentSession`.

---

### Agent

```python
from agent_framework import Agent

_agent = Agent(
    client=_openai_client,
    instructions="You are a helpful assistant. ...",
    tools=[search_web, get_code_snippet],
    context_providers=[
        InMemoryHistoryProvider(HISTORY_SOURCE_ID),
        PruningProvider(HISTORY_SOURCE_ID, MAX_HISTORY_MESSAGES),
    ],
)
```

`Agent` is the central orchestrator. It is **stateless by design** — it holds the system prompt, tools, and context provider configuration, but never stores conversation turns itself. All mutable state (message history, context) belongs to an `AgentSession`. This means the singleton `Agent` can safely serve many concurrent browser tabs.

Invoking the agent:

```python
result = await _agent.run(user_message, session=session)
```

`agent.run()` feeds the session's accumulated history plus the new user message into the LLM, resolves any tool calls, appends the assistant reply to the session, and returns the result.

---

### AgentSession — per-tab conversation memory

```python
from agent_framework import AgentSession

_sessions: dict[str, AgentSession] = {}

def _get_or_create_session(thread_id: str) -> AgentSession:
    if thread_id not in _sessions:
        _sessions[thread_id] = _agent.create_session()
    return _sessions[thread_id]
```

`AgentSession` is a **mutable container** that holds everything specific to one conversation: message history, context provider state, and any other per-turn data. `_agent.create_session()` is synchronous and returns a fresh session bound to that `Agent` instance.

The `thread_id` is a UUID generated in the browser's `sessionStorage` (one per tab). The backend stores sessions in a plain dict keyed by `thread_id`. Each `POST /chat` call looks up or creates the session, then passes it to `agent.run()`.

```python
session = _get_or_create_session(body.thread_id)
result  = await _agent.run(body.message, session=session)
```

Because each browser tab generates its own UUID on first load and persists it in `sessionStorage`, conversations are **fully isolated** between tabs — and survive page refreshes within the same tab.

---

### InMemoryHistoryProvider

```python
from agent_framework import InMemoryHistoryProvider

InMemoryHistoryProvider(HISTORY_SOURCE_ID)
```

`InMemoryHistoryProvider` is a built-in context provider that automatically saves and restores the conversation's message list in the session's in-memory state dictionary under the key `HISTORY_SOURCE_ID`. On each `agent.run()` call it injects the stored messages into the LLM context so the model sees the full conversation history.

The `HISTORY_SOURCE_ID` string (`"memory"`) is a shared key that ties `InMemoryHistoryProvider` to `PruningProvider` — both must reference the same source ID to operate on the same message list.

---

### BaseContextProvider and PruningProvider

`BaseContextProvider` is the Agent Framework's hook system for injecting logic before and after every agent turn. The framework calls lifecycle methods (`before_run`, `after_run`, etc.) on each registered provider in order.

`PruningProvider` is a custom subclass that caps the in-memory message history at a configurable limit:

```python
from agent_framework import BaseContextProvider, AgentSession

class PruningProvider(BaseContextProvider):
    def __init__(self, source_id: str, max_messages: int):
        super().__init__(source_id)
        self._max = max_messages

    async def after_run(self, *, agent, session: AgentSession, context, state: dict):
        messages = state.get("messages", [])
        if len(messages) > self._max:
            state["messages"] = messages[-self._max:]
```

After every turn, `after_run` receives the session's `state` dict (the same dict `InMemoryHistoryProvider` wrote into) and slices it to keep only the most recent `MAX_HISTORY_MESSAGES` (20). This prevents the prompt from growing unboundedly over a long conversation.

---

### Tools — wrapping Python functions as agent capabilities

Any `async` Python function can be registered as an agent tool. The Agent Framework uses the function's name, docstring, and `Annotated` parameter metadata to generate the JSON schema that is sent to the LLM as a tool definition.

```python
from typing import Annotated

async def search_web(
    query: Annotated[str, "A search query to look up current information on the web."]
) -> str:
    """Search the web for current information using the Bing-grounded Foundry agent."""
    result = await _foundry_agent.run(query)
    return _extract_text(result)

async def get_code_snippet(
    task: Annotated[str, "A description of the coding task or the code example you need."]
) -> str:
    """Generate a code snippet or implementation example using the code-snippet Foundry agent."""
    result = await _code_agent.run(task)
    return _extract_text(result)
```

Tools are passed directly to `Agent(tools=[...])`. When the LLM decides to call a tool, the framework invokes the function, captures the return value, appends it to the conversation as a tool-result message, then re-invokes the LLM — all transparently within a single `agent.run()` call.

The `_extract_text()` helper normalises the return from `agent.run()` since the framework returns a result object with either a `.content` or `.text` attribute depending on the version:

```python
def _extract_text(result) -> str:
    if hasattr(result, "content"):
        return result.content
    if hasattr(result, "text"):
        return result.text
    return str(result)
```

---

### AzureAIAgentClient — Foundry agent integration

`AzureAIAgentClient` (from the `agent-framework-azure-ai` package) wraps an already-deployed Azure AI Foundry agent. The pattern is identical for each Foundry agent — instantiate the client, call `.as_agent()` to get a runnable `Agent`-compatible object, then call `.run()` inside the tool function.

```python
from agent_framework_azure_ai import AzureAIAgentClient

# Web search agent (Bing-grounded)
_foundry_client = AzureAIAgentClient(
    project_endpoint=os.environ["AZURE_AI_PROJECT_ENDPOINT"],
    agent_id=os.environ["AZURE_AI_WEB_AGENT_ID"],
    credential=_credential,
)
_foundry_agent = _foundry_client.as_agent()

# Code snippet agent
_code_client = AzureAIAgentClient(
    project_endpoint=os.environ["AZURE_AI_PROJECT_ENDPOINT"],
    agent_id=os.environ["AZURE_AI_CODE_AGENT_ID"],
    credential=_credential,
)
_code_agent = _code_client.as_agent()
```

Key points:

- **`agent_id`** is the ID of the Foundry agent already deployed in Azure AI Studio (e.g. `asst_xxx`). No Foundry agent is created at startup — only a client wrapper is instantiated.
- **`as_agent()`** (not `create_agent()`) — in `agent-framework-azure-ai 1.0.0rc1` this is the method that returns the runnable agent proxy.
- Both clients share the same `project_endpoint` and the same `_credential` singleton.
- Both clients are **closed in the FastAPI lifespan** to release connections cleanly:

```python
@asynccontextmanager
async def lifespan(app: FastAPI):
    yield
    await _foundry_client.close()
    await _code_client.close()
    await _credential.close()
```

---

## Authentication

A single `azure.identity.aio.DefaultAzureCredential` instance is created at module load and shared across all Azure clients:

```python
from azure.identity.aio import DefaultAzureCredential
_credential = DefaultAzureCredential()
```

The `aio` (async) variant is required because `AzureOpenAIChatClient` and `AzureAIAgentClient` make async HTTP calls. `DefaultAzureCredential` picks up your `az login` session automatically — no API keys, no secrets in `.env`.

---

## Frontend — Angular session pattern

The Angular `ChatComponent` generates a UUID once per browser tab and stores it in `sessionStorage`:

```typescript
ngOnInit(): void {
  let id = sessionStorage.getItem('chat_thread_id');
  if (!id) {
    id = crypto.randomUUID();
    sessionStorage.setItem('chat_thread_id', id);
  }
  this.threadId = id;
}
```

Every HTTP request includes this `thread_id`:

```typescript
sendMessage(message: string, threadId: string) {
  return this.http.post<ChatResponse>('/chat', { message, thread_id: threadId });
}
```

This is what the backend uses to look up or create the `AgentSession`. The result: separate tabs get separate conversation histories, and refreshing the page within the same tab continues the same conversation (until the backend restarts).

The dev server proxies `/chat` and `/health` to `http://localhost:8000` via `proxy.conf.json`, so the Angular app needs no explicit backend URL in code.

---

## Project structure

```
pythonChat/
├── .env                        # secrets / config (gitignored)
├── requirements.txt
├── backend/
│   └── main.py                 # FastAPI app, all agent logic
└── frontend/                   # Angular 19 SPA
    ├── proxy.conf.json          # /chat → localhost:8000
    └── src/app/
        ├── chat/
        │   ├── chat.component.ts
        │   ├── chat.component.html
        │   └── chat.component.css
        └── services/
            └── chat.service.ts
```

---

## Prerequisites

- Python 3.10+
- Node.js + Angular CLI (`npm install -g @angular/cli`)
- Azure CLI logged in (`az login`)
- An Azure OpenAI resource with a chat deployment
- Two Azure AI Foundry agents deployed (web search, code snippets)

---

## Configuration

Edit `.env` in the project root:

```dotenv
# Azure OpenAI
AZURE_OPENAI_ENDPOINT=https://<your-resource>.openai.azure.com/
AZURE_OPENAI_CHAT_DEPLOYMENT_NAME=<your-deployment-name>
AZURE_OPENAI_API_VERSION=2025-01-01-preview

# Azure AI Foundry (both agents share the same project endpoint)
AZURE_AI_PROJECT_ENDPOINT=https://<your-resource>.services.ai.azure.com/api/projects/<project>
AZURE_AI_WEB_AGENT_ID=asst_<bing-grounded-agent-id>
AZURE_AI_CODE_AGENT_ID=asst_<code-snippet-agent-id>
```

No API keys needed — `DefaultAzureCredential` handles auth via your `az login` session.

---

## First-time setup

```powershell
# Python dependencies (--pre required for agent-framework 1.0.0rc1)
cd path/to/pythonChat
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt --pre

# Angular dependencies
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
Backend runs at `http://localhost:8000`. Verify with:
```powershell
curl http://localhost:8000/health
# {"status":"ok"}
```

**Terminal 2 — Frontend**
```powershell
cd path/to/pythonChat/frontend
ng serve
```
Frontend runs at `http://localhost:4200`.

Open `http://localhost:4200` in a browser and start chatting.

---

## Notes

- Conversation history resets when the backend restarts (in-memory only).
- The `opentelemetry-semantic-conventions-ai` package is pinned to `0.4.13` — version `0.4.14` removed `SpanAttributes.LLM_SYSTEM` which the agent framework depends on at import time.
