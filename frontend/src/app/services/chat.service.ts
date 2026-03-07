import { Injectable } from '@angular/core';
import { Observable } from 'rxjs';
import { MsalService } from '@azure/msal-angular';
import { environment } from '../../environments/environment';

// ---------------------------------------------------------------------------
// SSE event types emitted by the Magentic backend
// ---------------------------------------------------------------------------
export interface StatusEvent {
  type: 'status';
  text: string;
}

export interface AgentInvokedEvent {
  type: 'agent_invoked';
  agent: string;
  timestamp: number;
}

export interface OrchestratorEvent {
  type: 'orchestrator';
  event: 'plan_created' | 'replanned';
  text: string;   // the plan/replan content
}

export interface ProgressEvent {
  type: 'progress';
  is_satisfied: boolean;
  is_in_loop: boolean;
  is_progressing: boolean;
  next_speaker: string;
  instruction: string;
  stall_reason: string;
}

export interface AgentOutputEvent {
  type: 'agent_output';
  executor_id: string;
  text: string;
  new_speaker: boolean;
}

export interface ToolInvokedEvent {
  type: 'tool_invoked';
  tool: string;
  query: string;
  timestamp: number;
}

export interface ToolCompletedEvent {
  type: 'tool_completed';
  tool: string;
  query: string;
  summary: string;
  timestamp: number;
}

export interface ToolFailedEvent {
  type: 'tool_failed';
  tool: string;
  query: string;
  error: string;
  timestamp: number;
}

export interface PlanReviewEvent {
  type: 'plan_review';
  request_id: string;
  plan: string;
  current_progress: unknown;
}

export interface CompleteEvent {
  type: 'complete';
  reply: string;
}

export interface ErrorEvent {
  type: 'error';
  detail: string;
}

export type SseEvent =
  AgentOutputEvent |
  PlanReviewEvent |
  CompleteEvent |
  ErrorEvent |
  StatusEvent |
  OrchestratorEvent |
  ProgressEvent |
  AgentInvokedEvent |
  ToolInvokedEvent |
  ToolCompletedEvent |
  ToolFailedEvent;

// ---------------------------------------------------------------------------

@Injectable({ providedIn: 'root' })
export class ChatService {
  private readonly baseUrl = environment.apiConfig.uri;
  private readonly scopes = environment.apiConfig.scopes;

  constructor(private msalService: MsalService) {}

  private async getToken(): Promise<string> {
    const account = this.msalService.instance.getAllAccounts()[0];
    const result = await this.msalService.instance.acquireTokenSilent({ scopes: this.scopes, account });
    return result.accessToken;
  }

  /** POST to `url` and stream SSE events back as an Observable. */
  private streamPost(url: string, body: unknown): Observable<SseEvent> {
    return new Observable(subscriber => {
      let cancelled = false;

      (async () => {
        try {
          const token = await this.getToken();
          const response = await fetch(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Accept': 'text/event-stream',
              'Authorization': `Bearer ${token}`,
            },
            body: JSON.stringify(body),
          });

          if (!response.ok || !response.body) {
            subscriber.error(new Error(`HTTP ${response.status}`));
            return;
          }

          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';

          while (!cancelled) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';

            for (const line of lines) {
              if (line.startsWith('data: ')) {
                try {
                  const event = JSON.parse(line.slice(6)) as SseEvent;
                  subscriber.next(event);
                } catch { /* skip malformed line */ }
              }
            }
          }
          subscriber.complete();
        } catch (err) {
          if (!cancelled) subscriber.error(err);
        }
      })();

      return () => { cancelled = true; };
    });
  }

  sendMessageStream(
    message: string,
    threadId: string,
    mode: 'magentic' | 'simple',
  ): Observable<SseEvent> {
    return this.streamPost(`${this.baseUrl}/chat`, {
      message,
      thread_id: threadId,
      mode,
    });
  }

  reviewPlan(
    threadId: string,
    requestId: string,
    action: 'approve' | 'revise',
    feedback = '',
  ): Observable<SseEvent> {
    return this.streamPost(`${this.baseUrl}/chat/review`, {
      thread_id: threadId,
      request_id: requestId,
      action,
      feedback,
    });
  }

  async callFunctionAppViaApi(): Promise<{
    status: number;
    body: string;
    requested_scope: string;
    token_aud: string;
    token_preview: string;
  }> {
    const token = await this.getToken();
    const response = await fetch(`${this.baseUrl}/call-function-app`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    });
    const data = await response.json();
    if (!response.ok) {
      throw Object.assign(new Error(`HTTP ${response.status}`), { data });
    }
    return data;
  }
}
