import os
from contextlib import asynccontextmanager

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Security
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from typing import Annotated

from azure.identity.aio import DefaultAzureCredential
from agent_framework import Agent, AgentSession, BaseContextProvider, InMemoryHistoryProvider
from agent_framework.azure import AzureOpenAIChatClient
from agent_framework_azure_ai import AzureAIAgentClient
from fastapi_azure_auth import SingleTenantAzureAuthorizationCodeBearer

# ---------------------------------------------------------------------------
# Bootstrap
# ---------------------------------------------------------------------------
load_dotenv(dotenv_path=os.path.join(os.path.dirname(__file__), "..", ".env"))

# Shared constant — ties InMemoryHistoryProvider to PruningProvider
HISTORY_SOURCE_ID = "memory"
MAX_HISTORY_MESSAGES = 20

# Singleton async credential — reused for every Azure service call
_credential = DefaultAzureCredential()

# Singleton Azure OpenAI client
_openai_client = AzureOpenAIChatClient(
    endpoint=os.environ["AZURE_OPENAI_ENDPOINT"],
    deployment_name=os.environ["AZURE_OPENAI_CHAT_DEPLOYMENT_NAME"],
    api_version=os.getenv("AZURE_OPENAI_API_VERSION", "2025-01-01-preview"),
    credential=_credential,
)

# ---------------------------------------------------------------------------
# Entra ID / JWT auth scheme
# ---------------------------------------------------------------------------
_TENANT_ID = os.environ["AZURE_TENANT_ID"]
_API_CLIENT_ID = os.environ["AZURE_API_CLIENT_ID"]

azure_scheme = SingleTenantAzureAuthorizationCodeBearer(
    app_client_id=_API_CLIENT_ID,
    tenant_id=_TENANT_ID,
    scopes={
        f"api://{_API_CLIENT_ID}/user_impersonation": "Access API as user",
    },
)

# Singleton Foundry client — wraps your existing Bing-grounded agent
_foundry_client = AzureAIAgentClient(
    project_endpoint=os.environ["AZURE_AI_PROJECT_ENDPOINT"],
    agent_id=os.environ["AZURE_AI_WEB_AGENT_ID"],
    credential=_credential,
)
_foundry_agent = _foundry_client.as_agent()

# Singleton Foundry client — wraps the code-snippet agent
_code_client = AzureAIAgentClient(
    project_endpoint=os.environ["AZURE_AI_PROJECT_ENDPOINT"],
    agent_id=os.environ["AZURE_AI_CODE_AGENT_ID"],
    credential=_credential,
)
_code_agent = _code_client.as_agent()


# ---------------------------------------------------------------------------
# Pruning context provider
# ---------------------------------------------------------------------------
class PruningProvider(BaseContextProvider):
    """After each turn, trims the in-memory history to MAX_HISTORY_MESSAGES."""

    def __init__(self, source_id: str, max_messages: int):
        super().__init__(source_id)
        self._max = max_messages

    async def after_run(self, *, agent, session: AgentSession, context, state: dict):
        messages = state.get("messages", [])
        if len(messages) > self._max:
            state["messages"] = messages[-self._max:]


# ---------------------------------------------------------------------------
# Foundry tools
# ---------------------------------------------------------------------------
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


# ---------------------------------------------------------------------------
# Singleton agent (stateless — sessions carry the state)
# ---------------------------------------------------------------------------
_agent = Agent(
    client=_openai_client,
    instructions=(
        "You are a helpful assistant. "
        "When you need current information from the web — such as news, live data, "
        "or anything that may have changed recently — use the search_web tool. "
        "When the user asks for code examples, implementation snippets, or how to write "
        "specific code — use the get_code_snippet tool."
    ),
    tools=[search_web, get_code_snippet],
    context_providers=[
        InMemoryHistoryProvider(HISTORY_SOURCE_ID),
        PruningProvider(HISTORY_SOURCE_ID, MAX_HISTORY_MESSAGES),
    ],
)

# Per-browser-session store:  thread_id -> AgentSession
_sessions: dict[str, AgentSession] = {}


def _get_or_create_session(thread_id: str) -> AgentSession:
    """Return the existing AgentSession for this thread, or create a new one."""
    if thread_id not in _sessions:
        _sessions[thread_id] = _agent.create_session()
    return _sessions[thread_id]


def _extract_text(result) -> str:
    """Pull the reply string out of whatever agent.run() returns."""
    if hasattr(result, "content"):
        return result.content
    if hasattr(result, "text"):
        return result.text
    return str(result)


# ---------------------------------------------------------------------------
# FastAPI app
# ---------------------------------------------------------------------------
@asynccontextmanager
async def lifespan(app: FastAPI):
    # Load Entra ID OpenID configuration and signing keys at startup
    await azure_scheme.openid_config.load_config()
    yield
    await _foundry_client.close()
    await _code_client.close()
    await _credential.close()


app = FastAPI(
    title="PythonChat API",
    lifespan=lifespan,
    # Disable interactive docs — the API surface should not be publicly browsable
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:4200"],
    allow_methods=["GET", "POST"],
    allow_headers=["Authorization", "Content-Type"],
    allow_credentials=True,
)


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------
class ChatRequest(BaseModel):
    message: str
    thread_id: str


class ChatResponse(BaseModel):
    reply: str
    thread_id: str


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------
@app.get("/health")
async def health():
    return {"status": "ok"}


@app.post("/chat", response_model=ChatResponse)
async def chat(
    body: ChatRequest,
    token=Security(azure_scheme, scopes=["user_impersonation"]),
):
    if not body.message.strip():
        raise HTTPException(status_code=400, detail="message must not be empty")

    # Scope the session to the authenticated user so one user cannot access
    # another user's conversation history via a guessed thread_id
    user_oid = token.claims.get("oid", token.sub)
    session_key = f"{user_oid}:{body.thread_id}"
    session = _get_or_create_session(session_key)

    try:
        result = await _agent.run(body.message, session=session)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    return ChatResponse(reply=_extract_text(result), thread_id=body.thread_id)
