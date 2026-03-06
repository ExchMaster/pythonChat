import asyncio
import base64
import json
import logging
import os
import time
from contextlib import asynccontextmanager

import httpx
from dataclasses import dataclass, field
from typing import Annotated, Any, AsyncGenerator, Literal, cast

# Load .env early so LOG_LEVEL (and all other vars) are available immediately.
from dotenv import load_dotenv
load_dotenv(dotenv_path=os.path.join(os.path.dirname(__file__), "..", ".env"))

_LOG_LEVEL = os.getenv("LOG_LEVEL", "WARNING").upper()
logging.basicConfig(
    level=getattr(logging, _LOG_LEVEL, logging.WARNING),
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("magentic")

from fastapi import FastAPI, HTTPException, Security
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from azure.identity.aio import DefaultAzureCredential
from agent_framework import Agent, AgentResponseUpdate, Message, WorkflowEvent
from agent_framework.azure import AzureOpenAIChatClient
from agent_framework.orchestrations import (
    MagenticBuilder,
    MagenticOrchestratorEvent,
    MagenticOrchestratorEventType,
    MagenticPlanReviewRequest,
    MagenticProgressLedger,
)
from agent_framework_azure_ai import AzureAIAgentClient
from fastapi_azure_auth import SingleTenantAzureAuthorizationCodeBearer
from edgar import Company, set_identity

# ---------------------------------------------------------------------------
# Bootstrap
# ---------------------------------------------------------------------------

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

# Foundry clients — singletons for connection/credential reuse.
# Do NOT call .as_agent() here: a singleton Agent holds one persistent thread,
# causing the same query to accumulate repeatedly across Magentic rounds.
# Instead, call .as_agent() fresh inside each tool function so every invocation
# gets its own isolated Foundry thread.
_web_client = AzureAIAgentClient(
    project_endpoint=os.environ["AZURE_AI_PROJECT_ENDPOINT"],
    agent_id=os.environ["AZURE_AI_WEB_AGENT_ID"],
    credential=_credential,
)
_diagram_client = AzureAIAgentClient(
    project_endpoint=os.environ["AZURE_AI_PROJECT_ENDPOINT"],
    agent_id=os.environ["AZURE_AI_DIAGRAM_AGENT_ID"],
    credential=_credential,
)
_foci_client = AzureAIAgentClient(
    project_endpoint=os.environ["AZURE_AI_PROJECT_ENDPOINT"],
    agent_id=os.environ["AZURE_AI_FOCI_AGENT_ID"],
    credential=_credential,
)

# SEC EDGAR identity — required by sec.gov fair-access policy.
# Format: "Org Name contact@example.com"
set_identity(os.getenv("EDGAR_IDENTITY", "pythonChat research@example.com"))


# ---------------------------------------------------------------------------
# Tool functions (wrap Foundry agents)
# ---------------------------------------------------------------------------
async def search_web(
    query: Annotated[str, "A general web search query for broad coverage. Casts a wider net with lower trust threshold."]
) -> str:
    """Search the web broadly for current information, general context, and company background. Uses Bing-grounded Foundry agent with wider coverage but lower trust threshold than search_foci."""
    try:
        log.warning("[search_web] Calling Foundry web agent with query: %s", query)
        result = await _web_client.as_agent().run(query)
        log.warning("[search_web] Foundry result type: %s, value: %s", type(result), result)
        extracted = _extract_text(result)
        log.warning("[search_web] Extracted text: %s", extracted)
        return extracted
    except Exception as exc:
        log.error("[search_web] Exception occurred: %s", exc, exc_info=True)
        return f"Error calling web search tool: {exc}"


async def search_foci(
    query: Annotated[str, "A FOCI-specific search query prioritizing authoritative, high-trust regulatory sources."]
) -> str:
    """Search for FOCI-related information from authoritative, high-trust sources. Narrower scope than search_web but higher value for regulatory guidance, official documentation, and verified FOCI information."""
    try:
        log.warning("[search_foci] Calling Foundry FOCI agent with query: %s", query)
        result = await _foci_client.as_agent().run(query)
        log.warning("[search_foci] Foundry result type: %s, value: %s", type(result), result)
        extracted = _extract_text(result)
        log.warning("[search_foci] Extracted text: %s", extracted)
        return extracted
    except Exception as exc:
        log.error("[search_foci] Exception occurred: %s", exc, exc_info=True)
        return f"Error calling foci search tool: {exc}"


async def get_code_snippet(
    task: Annotated[str, "A request for a diagram, visualization, or code example to generate."]
) -> str:
    """Generate visuals or code examples using the diagram Foundry agent (code_interpreter)."""
    result = await _diagram_client.as_agent().run(task)
    return _extract_text(result)


async def lookup_company_ownership(
    company_name_or_ticker: Annotated[
        str,
        "The company name or stock ticker symbol to look up in SEC EDGAR for ownership filings.",
    ]
) -> str:
    """Query SEC EDGAR primary filings to surface major shareholders (SC 13D/SC 13G)
    and board composition (DEF 14A proxy). Returns authoritative ownership data
    for FOCI (Foreign Ownership, Control, or Influence) risk assessment."""

    def _sync_lookup() -> str:
        try:
            company = Company(company_name_or_ticker)
        except Exception as exc:
            return f"Could not locate '{company_name_or_ticker}' in SEC EDGAR: {exc}"

        sections: list[str] = [
            f"## SEC EDGAR — {company.name}  (CIK: {company.cik})",
        ]

        # SC 13D: >5% stake with intent to influence or change control (high FOCI relevance)
        try:
            filings_13d = company.get_filings(form="SC 13D").latest(5)
            if filings_13d:
                sections.append(
                    "\n### Beneficial Ownership >5% — Control Intent (SC 13D)\n"
                    "_Parties holding >5% with stated intent to influence or control the company._"
                )
                items = filings_13d if hasattr(filings_13d, "__iter__") else [filings_13d]
                for f in items:
                    filer = getattr(f, "filer", None) or getattr(f, "company", "Unknown")
                    sections.append(f"- **{f.filing_date}**: {filer}")
        except Exception:
            pass

        # SC 13G: >5% passive ownership (institutional / foreign funds)
        try:
            filings_13g = company.get_filings(form="SC 13G").latest(10)
            if filings_13g:
                sections.append(
                    "\n### Beneficial Ownership >5% — Passive Holders (SC 13G)\n"
                    "_Institutional or passive investors holding a >5% stake._"
                )
                items = filings_13g if hasattr(filings_13g, "__iter__") else [filings_13g]
                for f in items:
                    filer = getattr(f, "filer", None) or getattr(f, "company", "Unknown")
                    sections.append(f"- **{f.filing_date}**: {filer}")
        except Exception:
            pass

        # DEF 14A: Proxy statement — board composition and director nationalities
        try:
            proxy_filings = company.get_filings(form="DEF 14A").latest(1)
            if proxy_filings:
                pf = (
                    proxy_filings[0]
                    if hasattr(proxy_filings, "__getitem__")
                    else proxy_filings
                )
                sections.append(
                    f"\n### Most Recent Proxy Statement (DEF 14A — Board Composition)\n"
                    f"- **Filed**: {pf.filing_date}\n"
                    f"- Review director names, nationalities, and any foreign government affiliations."
                )
        except Exception:
            pass

        return (
            "\n".join(sections)
            if len(sections) > 1
            else f"No ownership filings found for '{company_name_or_ticker}' in SEC EDGAR."
        )

    # edgartools is synchronous; run in thread pool to avoid blocking the event loop
    return await asyncio.to_thread(_sync_lookup)


def _extract_text(result) -> str:
    if hasattr(result, "content"):
        return result.content
    if hasattr(result, "text"):
        return result.text
    return str(result)


def _extract_reply_text(result: Any) -> str:
    if isinstance(result, list) and result:
        last = result[-1]
        if hasattr(last, "text"):
            return last.text
    return _extract_text(result)


class _InstrumentedManagerAgent:
    """Wraps the Magentic manager's LLM agent to emit live status updates
    during planning phases.  The wrapper is transparent — all attributes are
    forwarded to the inner agent; only ``run()`` is intercepted.

    Call sequence inside ``StandardMagenticManager``:
      #1  plan()   → facts gathering       → label: \"🔍 Gathering facts…\"
      #2  plan()   → plan creation         → label: \"📋 Creating plan…\"
      #3  replan() → update facts          → label: \"🔄 Updating facts…\"
      #4  replan() → update plan           → label: \"📋 Revising plan…\"
      3+  create_progress_ledger (rounds)  → label: \"⚙️ Evaluating progress…\"
      last prepare_final_answer            → label: \"✍️ Synthesizing answer…\"

    Because progress-ledger calls are already surfaced by ``PROGRESS_LEDGER_UPDATED``
    events, we only need to label the planning calls (1-2) and the final-answer call.
    We detect the final-answer call via a flag set by the caller.
    """

    _PLANNING_LABELS: dict[int, str] = {
        1: "🔍 Gathering facts about your request…",
        2: "📋 Creating a step-by-step plan…",
        3: "🔄 Updating facts based on feedback…",
        4: "📋 Revising the plan…",
    }

    def __init__(self, inner: Any, status_queue: "asyncio.Queue[dict]") -> None:
        self._inner = inner
        self._queue = status_queue
        self._call_count = 0

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)

    async def run(self, messages: Any) -> Any:
        self._call_count += 1
        label = self._PLANNING_LABELS.get(
            self._call_count,
            "⚙️ Evaluating progress…",
        )
        await self._queue.put({"type": "status", "text": label})
        log.debug("[instrumented] manager LLM call #%d — %s", self._call_count, label)
        return await self._inner.run(messages)


# ---------------------------------------------------------------------------
# Session state — per user+thread
# ---------------------------------------------------------------------------
@dataclass
class SessionState:
    """Holds the agent instances and conversation log for one user+thread."""
    # Participant agents — reused across turns so their internal threads
    # persist and give the manager continuity within a session
    web_agent: Agent
    code_agent: Agent
    edgar_agent: Agent
    foci_agent: Agent
    manager_agent: Agent
    simple_agent: Agent
    # Running log of the conversation for multi-turn context
    conversation_log: list[dict] = field(default_factory=list)


@dataclass
class PendingReview:
    """Holds a paused Magentic workflow awaiting human plan approval."""
    workflow: Any
    pending_event: WorkflowEvent
    session_key: str
    status_queue: "asyncio.Queue[dict] | None" = None


# Keyed by "{user_oid}:{thread_id}"
_sessions: dict[str, SessionState] = {}

# Keyed by request_id (from WorkflowEvent.request_id)
_pending_reviews: dict[str, PendingReview] = {}


def _get_or_create_session(user_oid: str, thread_id: str) -> SessionState:
    key = f"{user_oid}:{thread_id}"
    if key not in _sessions:
        _sessions[key] = SessionState(
            web_agent=Agent(
                name="WebResearcher",
                description=(
                    "General web research specialist. Use for current events, "
                    "company background, news, and broad contextual information. "
                    "Wider net, broader coverage, lower trust threshold."
                ),
                instructions=(
                    "You are a Web Researcher. Find current information and broad context "
                    "using the search_web tool. Cast a wide net to gather general background, "
                    "recent news, and contextual details. Summarise findings clearly."
                ),
                client=_openai_client,
                tools=[search_web],
            ),
            simple_agent=Agent(
                name="SimpleAI",
                description=(
                    "Specialist in research and information gathering. "
                    "Use for questions about current events, live data, facts, or "
                    "anything that may have changed recently."
                ),
                instructions=(
                    "You are SimpleAI. Provide clear, conversational answers and "
                    "use the search_foci tool first, then search_web if needed."
                ),
                client=_openai_client,
                tools=[search_foci, search_web],
            ),
            code_agent=Agent(
                name="DiagramAssistant",
                description=(
                    "Specialist in creating visuals and executable examples. "
                    "Use for diagramming, data exploration, and code examples."
                ),
                instructions=(
                    "You are a Diagram Assistant. Use the get_code_snippet tool "
                    "to create diagrams or visual outputs (via code_interpreter) "
                    "and include brief commentary explaining what you generated."
                ),
                client=_openai_client,
                tools=[get_code_snippet],
            ),
            edgar_agent=Agent(
                name="OwnershipResearcher",
                description=(
                    "Specialist in SEC EDGAR filings and corporate ownership structures. "
                    "Use to look up beneficial ownership (SC 13D/SC 13G) and board "
                    "composition (DEF 14A proxy) for any publicly traded company. "
                    "Essential for identifying foreign ownership or control indicators."
                ),
                instructions=(
                    "You are an Ownership Researcher specializing in FOCI analysis. "
                    "Use the lookup_company_ownership tool to retrieve SEC EDGAR filings "
                    "for a company. Report all beneficial owners >5%, their nationality "
                    "where determinable, and any board members with potential foreign "
                    "government affiliations. Flag any SC 13D filers as high-priority "
                    "since they signal intent to influence or control the company."
                ),
                client=_openai_client,
                tools=[lookup_company_ownership],
            ),
            foci_agent=Agent(
                name="FociResearcher",
                description=(
                    "FOCI-specific authoritative source specialist. Use for FOCI regulations, "
                    "official guidance, verified compliance standards, and authoritative "
                    "regulatory information. Narrower scope, higher value, higher trust."
                ),
                instructions=(
                    "You are a FOCI Research Specialist. Use the search_foci tool to find "
                    "authoritative, high-trust information about FOCI regulations, NISPOM guidance, "
                    "compliance standards, and official government or regulatory sources. "
                    "Prioritize verified, authoritative sources over general web content. "
                    "Summarise findings with emphasis on regulatory accuracy."
                ),
                client=_openai_client,
                tools=[search_foci],
            ),
            manager_agent=Agent(
                name="MagenticManager",
                description="FOCI Risk Assessment Coordinator.",
                instructions=(
                    "You are a FOCI (Foreign Ownership, Control, or Influence) Risk Assessment "
                    "Coordinator. Your goal is to produce a structured FOCI risk report for "
                    "the subject company.\n\n"
                    "A complete FOCI assessment must address:\n"
                    "1. **Company identity** — legal name, CIK, state of incorporation, primary business\n"
                    "2. **Foreign ownership** — beneficial owners >5% (SC 13D/SC 13G), nationality, intent\n"
                    "3. **Foreign control** — foreign board members or executive influence (DEF 14A proxy)\n"
                    "4. **Foreign influence** — material contracts, licensing, or relationships with foreign entities\n"
                    "5. **Risk level** — None / Low / Moderate / High with justification\n"
                    "6. **Mitigation recommendation** — if risk > Low, recommend appropriate NISPOM "
                    "instrument: Board Resolution, Security Control Agreement (SCA), Special Security "
                    "Agreement (SSA), Proxy Agreement, or Voting Trust Agreement\n\n"
                    "**Agent Selection Strategy:**\n"
                    "- Use OwnershipResearcher for authoritative SEC EDGAR ownership and proxy filings.\n"
                    "- **For comprehensive coverage, use BOTH FociResearcher AND WebResearcher together:**\n"
                    "  - FociResearcher provides high-value authoritative sources (FOCI regulations, NISPOM guidance, official standards)\n"
                    "  - WebResearcher provides broader context (current news, company background, general information)\n"
                    "  - **On conflicts:** FociResearcher takes precedence (authoritative sources trump general web)\n"
                    "- Use DiagramAssistant when a diagram, visualization, or computed example would improve clarity.\n\n"
                    "Synthesize all findings into a clear, structured markdown report."
                ),
                client=_openai_client,
            ),
        )
    return _sessions[key]


def _build_workflow(
    session: SessionState,
    status_queue: "asyncio.Queue[dict] | None" = None,
) -> Any:
    """Create a fresh workflow per request for state isolation.
    Agent instances are shared so their threads persist across turns.
    When *status_queue* is provided the manager's LLM agent is wrapped with
    ``_InstrumentedManagerAgent`` so every LLM call emits a live status update.
    """
    manager = (
        _InstrumentedManagerAgent(session.manager_agent, status_queue)
        if status_queue is not None
        else session.manager_agent
    )
    return MagenticBuilder(
        participants=[session.web_agent, session.code_agent, session.edgar_agent, session.foci_agent],
        manager_agent=manager,
        enable_plan_review=True,
        max_round_count=20,   # rounds = individual agent turns; 20 gives ample room for multi-step tasks
        max_stall_count=5,    # consecutive turns with no progress before replanning
        max_reset_count=3,    # full replan cycles allowed before giving up
    ).build()


def _build_task(message: str, conversation_log: list[dict]) -> str:
    """Prepend conversation history so the manager has multi-turn context."""
    if not conversation_log:
        return message
    history = "\n".join(
        f"{'User' if e['role'] == 'user' else 'Assistant'}: {e['text']}"
        for e in conversation_log[-10:]
    )
    return f"Previous conversation:\n{history}\n\nCurrent task: {message}"


def _sse(payload: dict) -> str:
    """Format a dict as a single SSE data line."""
    return f"data: {json.dumps(payload)}\n\n"


async def _run_workflow_stream(
    workflow: Any,
    task_or_responses: Any,
    session: SessionState,
    is_continuation: bool = False,
    status_queue: "asyncio.Queue[dict] | None" = None,
) -> AsyncGenerator[str, None]:
    """Drive a Magentic workflow and yield SSE strings.

    When *status_queue* is provided (i.e. the workflow was built with an
    ``_InstrumentedManagerAgent``), the loop polls every 50 ms so that status
    updates pushed by the agent wrapper reach the client in real time — even
    during the long silent gap while the manager calls the LLM for fact gathering
    and planning.

    Emits:
      {"type": "status",       "text": "..."}
      {"type": "agent_output", "executor_id": "...", "text": "...", "new_speaker": bool}
      {"type": "orchestrator", "event": "plan_created"|"replanned", "text": "..."}
      {"type": "progress",     ...ledger fields...}
      {"type": "plan_review",  "request_id": "...", "plan": "..."}  — then stops
      {"type": "complete",     "reply": "..."}
      {"type": "error",        "detail": "..."}
    """
    round_count = 0
    t_start = time.perf_counter()
    phase = "continuation" if is_continuation else "initial"
    log.debug("[magentic] workflow START (%s)", phase)

    def _drain_queue() -> list[str]:
        """Return SSE strings for any pending status updates (non-blocking)."""
        chunks: list[str] = []
        if status_queue is not None:
            while True:
                try:
                    chunks.append(_sse(status_queue.get_nowait()))
                except asyncio.QueueEmpty:
                    break
        return chunks

    # poll_timeout: when we have a live status queue we wake up every 50 ms so
    # that instrumented-agent status messages reach the client quickly even
    # while we are awaiting the next workflow event.  When there is no queue we
    # use None (block forever) which is equivalent to a plain async-for loop.
    poll_timeout: float | None = 0.05 if status_queue is not None else None

    try:
        stream = (
            workflow.run(responses=task_or_responses, stream=True)
            if is_continuation
            else workflow.run(task_or_responses, stream=True)
        )

        last_message_id: str | None = None
        aiter = stream.__aiter__()
        next_task: asyncio.Task = asyncio.create_task(aiter.__anext__())

        try:
            while True:
                # ── Flush any queued status updates from the instrumented agent
                for chunk in _drain_queue():
                    yield chunk

                done, _ = await asyncio.wait({next_task}, timeout=poll_timeout)

                if not done:
                    # Timed out — loop back and drain the queue again
                    continue

                # Task is done — unwrap result or handle termination
                try:
                    event = next_task.result()
                except StopAsyncIteration:
                    # Stream exhausted — flush any last status updates
                    for chunk in _drain_queue():
                        yield chunk
                    break
                except Exception as exc:
                    elapsed = time.perf_counter() - t_start
                    log.debug(
                        "[magentic] workflow ERROR | rounds=%d | elapsed=%.1fs | %s",
                        round_count, elapsed, exc,
                    )
                    yield _sse({"type": "error", "detail": str(exc)})
                    break

                # ── Status: manager starting a new coordination round ──────
                if event.type == "superstep_started":
                    round_num = event.iteration or 0
                    yield _sse({"type": "status", "text": f"Round {round_num} — manager coordinating…"})

                # ── Status: which agent is being invoked ────────────────────
                elif event.type == "executor_invoked" and event.executor_id:
                    yield _sse({"type": "status", "text": f"{event.executor_id} is working…"})

                # ── Streaming agent output ──────────────────────────────────
                elif event.type == "output" and isinstance(event.data, AgentResponseUpdate):
                    if event.data.message_id != last_message_id:
                        last_message_id = event.data.message_id
                        round_count += 1
                        elapsed = time.perf_counter() - t_start
                        log.debug(
                            "[magentic] round %d | agent=%-20s | elapsed=%.1fs",
                            round_count,
                            event.executor_id or "unknown",
                            elapsed,
                        )
                        yield _sse({
                            "type": "agent_output",
                            "executor_id": event.executor_id or "",
                            "text": "",
                            "new_speaker": True,
                        })
                    yield _sse({
                        "type": "agent_output",
                        "executor_id": event.executor_id or "",
                        "text": str(event.data),
                        "new_speaker": False,
                    })

                # ── Magentic orchestrator lifecycle events ──────────────────
                elif event.type == "magentic_orchestrator" and isinstance(event.data, MagenticOrchestratorEvent):
                    orch_event: MagenticOrchestratorEvent = event.data
                    if orch_event.event_type == MagenticOrchestratorEventType.PLAN_CREATED:
                        plan_text = (
                            orch_event.content.text
                            if hasattr(orch_event.content, "text")
                            else str(orch_event.content)
                        )
                        yield _sse({"type": "orchestrator", "event": "plan_created", "text": plan_text})

                    elif orch_event.event_type == MagenticOrchestratorEventType.REPLANNED:
                        new_plan = (
                            orch_event.content.text
                            if hasattr(orch_event.content, "text")
                            else str(orch_event.content)
                        )
                        yield _sse({"type": "orchestrator", "event": "replanned", "text": new_plan})

                    elif orch_event.event_type == MagenticOrchestratorEventType.PROGRESS_LEDGER_UPDATED and isinstance(orch_event.content, MagenticProgressLedger):
                        ledger: MagenticProgressLedger = orch_event.content
                        yield _sse({
                            "type": "progress",
                            "is_satisfied":   bool(ledger.is_request_satisfied.answer),
                            "is_in_loop":     bool(ledger.is_in_loop.answer),
                            "is_progressing": bool(ledger.is_progress_being_made.answer),
                            "next_speaker":   str(ledger.next_speaker.answer),
                            "instruction":    str(ledger.instruction_or_question.answer),
                            "stall_reason":   ledger.is_in_loop.reason if ledger.is_in_loop.answer else "",
                        })
                        log.debug(
                            "[magentic] progress | satisfied=%s | in_loop=%s | next=%s | instruction=%s",
                            ledger.is_request_satisfied.answer,
                            ledger.is_in_loop.answer,
                            ledger.next_speaker.answer,
                            ledger.instruction_or_question.answer,
                        )

                # ── Plan review — pause stream, await human decision ────────
                elif event.type == "request_info" and event.request_type is MagenticPlanReviewRequest:
                    event_data = cast(MagenticPlanReviewRequest, event.data)
                    plan_text = (
                        event_data.plan.text
                        if hasattr(event_data.plan, "text")
                        else str(event_data.plan)
                    )
                    session_key = next(
                        (k for k, v in _sessions.items() if v is session), ""
                    )
                    _pending_reviews[event.request_id] = PendingReview(
                        workflow=workflow,
                        pending_event=event,
                        session_key=session_key,
                        status_queue=status_queue,
                    )
                    progress = (
                        event_data.current_progress.to_dict()
                        if event_data.current_progress is not None
                        else None
                    )
                    yield _sse({
                        "type": "plan_review",
                        "request_id": event.request_id,
                        "plan": plan_text,
                        "current_progress": progress,
                    })
                    # Do NOT break/return here. The executor already returned after
                    # emitting request_info, so the stream will exhaust naturally.
                    # Letting it exhaust fires the cleanup hook which resets
                    # workflow._is_running = False, allowing the /chat/review
                    # endpoint to call workflow.run(responses=...) successfully.

                # ── Final synthesised output ────────────────────────────────
                elif event.type == "output":
                    messages = cast(list[Message], event.data)
                    reply = messages[-1].text if messages else ""
                    elapsed = time.perf_counter() - t_start
                    log.debug(
                        "[magentic] workflow COMPLETE | total_rounds=%d | total_time=%.1fs",
                        round_count, elapsed,
                    )
                    yield _sse({"type": "complete", "reply": reply})

                # Schedule the next event fetch
                next_task = asyncio.create_task(aiter.__anext__())

        finally:
            # Always cancel the pending task to avoid resource leaks
            if not next_task.done():
                next_task.cancel()
                try:
                    await next_task
                except (asyncio.CancelledError, StopAsyncIteration, Exception):
                    pass

    except Exception as exc:
        elapsed = time.perf_counter() - t_start
        log.debug(
            "[magentic] workflow ERROR | total_rounds=%d | total_time=%.1fs | error=%s",
            round_count, elapsed, exc,
        )
        yield _sse({"type": "error", "detail": str(exc)})


# ---------------------------------------------------------------------------
# FastAPI app
# ---------------------------------------------------------------------------
@asynccontextmanager
async def lifespan(app: FastAPI):
    await azure_scheme.openid_config.load_config()
    yield
    await _web_client.close()
    await _diagram_client.close()
    await _foci_client.close()
    await _credential.close()


app = FastAPI(
    title="PythonChat API",
    lifespan=lifespan,
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)

_CORS_ORIGINS = [
    o.strip()
    for o in os.getenv("CORS_ORIGINS", "http://localhost:4200").split(",")
    if o.strip()
]

# Function App config — used by the /call-function-app proxy route
_FUNC_APP_URL = os.environ["FUNCTION_APP_URL"]
# .default is REQUIRED for DefaultAzureCredential (client-credentials / app identity flow).
# user_impersonation is a *delegated* scope and cannot be used in app-to-app flows.
_FUNC_APP_SCOPE = os.getenv(
    "FUNCTION_APP_SCOPE",
    "api://22d966d1-9f2b-4c4a-bb4d-2f480179f80f/.default",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=_CORS_ORIGINS,
    allow_methods=["GET", "POST"],
    allow_headers=["Authorization", "Content-Type", "Accept"],
    allow_credentials=True,
)


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------
class ChatRequest(BaseModel):
    message: str
    thread_id: str
    mode: Literal["magentic", "simple"] = "magentic"


class ReviewRequest(BaseModel):
    thread_id: str
    request_id: str
    action: str          # "approve" or "revise"
    feedback: str = ""


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------
@app.get("/health")
async def health():
    return {"status": "ok"}


def _decode_jwt_aud(token: str) -> str:
    """Extract the `aud` claim from a JWT without verifying the signature."""
    try:
        parts = token.split(".")
        if len(parts) < 2:
            return "<malformed JWT>"
        payload_bytes = base64.urlsafe_b64decode(parts[1] + "==")
        payload = json.loads(payload_bytes)
        aud = payload.get("aud", "<not present>")
        return str(aud)
    except Exception as exc:
        return f"<decode error: {exc}>"


@app.post("/call-function-app")
async def call_function_app_via_api(
    token=Security(azure_scheme, scopes=["user_impersonation"]),
):
    """Proxy: call the Azure Function App using DefaultAzureCredential (app identity).
    Logs the API-acquired JWT used for the downstream Function App call.
    """
    scope = _FUNC_APP_SCOPE
    func_url = _FUNC_APP_URL

    # ── Step 1: acquire a token via the API's own identity ───────────
    try:
        az_token = await _credential.get_token(scope)
    except Exception as exc:
        log.warning("[FuncAppCall] Token acquisition FAILED: %s", exc)
        raise HTTPException(status_code=502, detail=f"Token acquisition failed: {exc}")

    bearer = az_token.token
    aud = _decode_jwt_aud(bearer)
    log.warning("[FuncAppCall] API->Function JWT: %s", bearer)

    # ── Step 2: POST to the Function App ─────────────────────────────
    try:
        async with httpx.AsyncClient(timeout=30.0) as client:
            response = await client.post(
                func_url,
                headers={
                    "Authorization": f"Bearer {bearer}",
                    "Content-Type": "application/json",
                },
            )
    except httpx.RequestError as exc:
        log.warning("[FuncAppCall] Network error: %s", exc)
        raise HTTPException(status_code=502, detail=f"Network error calling Function App: {exc}")

    # ── Step 3: return response details to caller for troubleshooting ─
    resp_body = response.text

    return {
        "status": response.status_code,
        "body": resp_body,
        "requested_scope": scope,
        "token_aud": aud,
        "token_preview": bearer[:40] + "..." if len(bearer) > 40 else bearer,
    }


@app.post("/chat")
async def chat(
    body: ChatRequest,
    token=Security(azure_scheme, scopes=["user_impersonation"]),
):
    """Start a new Magentic workflow run. Returns an SSE stream."""
    if not body.message.strip():
        raise HTTPException(status_code=400, detail="message must not be empty")

    log.warning("[chat] Received mode: %s (type: %s)", body.mode, type(body.mode))

    user_oid = token.claims.get("oid", token.sub)
    session = _get_or_create_session(user_oid, body.thread_id)
    session.conversation_log.append({"role": "user", "text": body.message})

    task = _build_task(body.message, session.conversation_log[:-1])

    if body.mode == "simple":
        async def simple_stream():
            reply_holder: dict[str, str | None] = {"reply": None}
            try:
                log.warning("[simple_stream] Starting SimpleAI run with task: %s", task[:100])
                yield _sse({"type": "status", "text": "SimpleAI is thinking..."})
                result = await session.simple_agent.run(task)
                log.warning("[simple_stream] SimpleAI agent returned: %s (type: %s)", result, type(result))
                reply = _extract_reply_text(result)
                log.warning("[simple_stream] Extracted reply: %s", reply)
                reply_holder["reply"] = reply
                yield _sse({
                    "type": "agent_output",
                    "executor_id": "SimpleAI",
                    "text": "",
                    "new_speaker": True,
                })
                if reply:
                    yield _sse({
                        "type": "agent_output",
                        "executor_id": "SimpleAI",
                        "text": reply,
                        "new_speaker": False,
                    })
                yield _sse({"type": "complete", "reply": reply})
            except Exception as exc:
                log.error("[simple_stream] Exception: %s", exc, exc_info=True)
                yield _sse({"type": "error", "detail": str(exc)})
            finally:
                if reply_holder["reply"] is not None:
                    session.conversation_log.append({
                        "role": "assistant",
                        "text": reply_holder["reply"],
                    })

        return StreamingResponse(simple_stream(), media_type="text/event-stream")

    status_queue: asyncio.Queue[dict] = asyncio.Queue()
    workflow = _build_workflow(session, status_queue)

    async def event_stream():
        reply = None
        async for chunk in _run_workflow_stream(workflow, task, session, status_queue=status_queue):
            yield chunk
            try:
                parsed = json.loads(chunk.removeprefix("data: ").strip())
                if parsed.get("type") == "complete":
                    reply = parsed.get("reply", "")
            except Exception:
                pass
        if reply is not None:
            session.conversation_log.append({"role": "assistant", "text": reply})

    return StreamingResponse(event_stream(), media_type="text/event-stream")


@app.post("/chat/review")
async def review_plan(
    body: ReviewRequest,
    token=Security(azure_scheme, scopes=["user_impersonation"]),
):
    """Resume a paused Magentic workflow after human plan review."""
    pending = _pending_reviews.pop(body.request_id, None)
    if pending is None:
        raise HTTPException(status_code=404, detail="No pending plan review with that request_id")

    user_oid = token.claims.get("oid", token.sub)
    session_key = f"{user_oid}:{body.thread_id}"

    if pending.session_key != session_key:
        raise HTTPException(status_code=403, detail="Plan review does not belong to this session")

    event_data = cast(MagenticPlanReviewRequest, pending.pending_event.data)
    if body.action == "approve":
        responses = {body.request_id: event_data.approve()}
    elif body.action == "revise":
        if not body.feedback.strip():
            raise HTTPException(status_code=400, detail="feedback required for revise action")
        responses = {body.request_id: event_data.revise(body.feedback)}
    else:
        raise HTTPException(status_code=400, detail="action must be 'approve' or 'revise'")

    session = _sessions.get(session_key)

    async def event_stream():
        reply = None
        async for chunk in _run_workflow_stream(
            pending.workflow, responses, session, is_continuation=True,
            status_queue=pending.status_queue,
        ):
            yield chunk
            try:
                parsed = json.loads(chunk.removeprefix("data: ").strip())
                if parsed.get("type") == "complete":
                    reply = parsed.get("reply", "")
            except Exception:
                pass
        if reply is not None and session is not None:
            session.conversation_log.append({"role": "assistant", "text": reply})

    return StreamingResponse(event_stream(), media_type="text/event-stream")
