import { Component, OnInit, AfterViewChecked, OnDestroy, ViewChild, ElementRef, ChangeDetectorRef } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CommonModule } from '@angular/common';
import { Subscription } from 'rxjs';
import { MsalService } from '@azure/msal-angular';
import { MarkdownModule } from 'ngx-markdown';
import { ChatService, SseEvent, OrchestratorEvent, ProgressEvent } from '../services/chat.service';
import { FanoutDashboardComponent, DashboardEvent } from '../fanout-dashboard/fanout-dashboard.component';
import { environment } from '../../environments/environment';

export interface Message {
  role: 'user' | 'assistant';
  text: string;
}

export interface StreamingBlock {
  speakerName: string;
  text: string;
}

@Component({
  selector: 'app-chat',
  imports: [CommonModule, FormsModule, MarkdownModule, FanoutDashboardComponent],
  templateUrl: './chat.component.html',
  styleUrl: './chat.component.css',
})
export class ChatComponent implements OnInit, AfterViewChecked, OnDestroy {
  @ViewChild('messageList') private messageList!: ElementRef<HTMLElement>;
  @ViewChild('chatInput') private chatInput!: ElementRef<HTMLTextAreaElement>;

  messages: Message[] = [];
  inputText = '';
  loading = false;
  threadId = '';
  displayName = '';

  // Live agent-work blocks shown while the workflow executes
  isStreaming = false;
  streamingBlocks: StreamingBlock[] = [];
  statusText = '';          // latest backend status line shown in the spinner / agent bubble
  isReplanning = false;     // true briefly when stall triggers a replan
  nextSpeaker = '';         // from progress ledger — who acts next
  instruction = '';         // from progress ledger — what they must do
  currentAgent = '';        // track active agent to associate tool events

  chatMode: 'magentic' | 'simple' = 'simple';
  showDashboard = false;
  dashboardWidth = 720;
  dashboardEvents: DashboardEvent[] = [];

  // Plan review gate
  isAwaitingReview = false;
  pendingPlanText = '';
  pendingRequestId = '';
  reviewFeedback = '';
  showReviseInput = false;

  isCalling = false;
  isCallingViaApi = false;

  private streamSub?: Subscription;
  private isResizingDashboard = false;

  private readonly minDashboardWidth = 360;
  private readonly maxDashboardWidth = 1000;

  private readonly onDashboardResize = (event: MouseEvent): void => {
    if (!this.isResizingDashboard) return;
    const viewportWidth = window.innerWidth;
    const desiredWidth = viewportWidth - event.clientX;
    this.dashboardWidth = Math.max(
      this.minDashboardWidth,
      Math.min(this.maxDashboardWidth, desiredWidth)
    );
    this.cdr.detectChanges();
  };

  private readonly stopDashboardResize = (): void => {
    if (!this.isResizingDashboard) return;
    this.isResizingDashboard = false;
    document.removeEventListener('mousemove', this.onDashboardResize);
    document.removeEventListener('mouseup', this.stopDashboardResize);
    localStorage.setItem('dashboard_width', String(this.dashboardWidth));
  };

  constructor(
    private chatService: ChatService,
    private cdr: ChangeDetectorRef,
    private msalService: MsalService,
  ) {}

  ngOnInit(): void {
    let id = sessionStorage.getItem('chat_thread_id');
    if (!id) {
      id = crypto.randomUUID();
      sessionStorage.setItem('chat_thread_id', id);
    }
    this.threadId = id;

    const account = this.msalService.instance.getAllAccounts()[0];
    if (account) {
      const claims = account.idTokenClaims as Record<string, unknown> | undefined;
      this.displayName =
        (claims?.['given_name'] as string) ||
        account.name?.split(' ')[0] ||
        account.username.split('@')[0];
    }

    const dashboardPref = localStorage.getItem('show_dashboard');
    this.showDashboard = dashboardPref === 'true';

    const savedWidth = Number(localStorage.getItem('dashboard_width'));
    if (!Number.isNaN(savedWidth) && savedWidth > 0) {
      this.dashboardWidth = Math.max(
        this.minDashboardWidth,
        Math.min(this.maxDashboardWidth, savedWidth)
      );
    }
  }

  ngAfterViewChecked(): void {
    this.scrollToBottom();
  }

  ngOnDestroy(): void {
    this.streamSub?.unsubscribe();
    document.removeEventListener('mousemove', this.onDashboardResize);
    document.removeEventListener('mouseup', this.stopDashboardResize);
  }

  logout(): void {
    this.msalService.logoutRedirect();
  }

  toggleMode(): void {
    this.chatMode = this.chatMode === 'simple' ? 'magentic' : 'simple';
    console.log('[toggleMode] New mode:', this.chatMode);
  }

  toggleDashboard(): void {
    this.showDashboard = !this.showDashboard;
    localStorage.setItem('show_dashboard', String(this.showDashboard));
  }

  startDashboardResize(event: MouseEvent): void {
    event.preventDefault();
    this.isResizingDashboard = true;
    document.addEventListener('mousemove', this.onDashboardResize);
    document.addEventListener('mouseup', this.stopDashboardResize);
  }

  async callFunctionApp(): Promise<void> {
    if (this.isCalling) return;
    this.isCalling = true;
    try {
      const account = this.msalService.instance.getAllAccounts()[0];
      const result = await this.msalService.instance.acquireTokenSilent({
        scopes: environment.functionAppScopes,
        account,
      });
      const response = await fetch(environment.functionAppUrl, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${result.accessToken}`,
          'Content-Type': 'application/json',
        },
      });
      const text = await response.text();
      console.log(`[CallFunctionApp] Status: ${response.status}`, text);
    } catch (err) {
      console.error('[CallFunctionApp] Error:', err);
    } finally {
      this.isCalling = false;
      this.cdr.detectChanges();
    }
  }

  async callFunctionAppViaApi(): Promise<void> {
    if (this.isCallingViaApi) return;
    this.isCallingViaApi = true;
    this.cdr.detectChanges();
    try {
      const result = await this.chatService.callFunctionAppViaApi();
      console.log(
        '[InitiateAPICall] Success!',
        '\n  Function App HTTP status :', result.status,
        '\n  Requested scope          :', result.requested_scope,
        '\n  Token aud (granted)      :', result.token_aud,
        '\n  Token preview            :', result.token_preview,
        '\n  Function App body        :', result.body,
      );
    } catch (err: any) {
      console.error('[InitiateAPICall] Error:', err);
      if (err?.data) {
        console.error('[InitiateAPICall] Error detail from backend:', err.data);
      }
    } finally {
      this.isCallingViaApi = false;
      this.cdr.detectChanges();
    }
  }

  // ---------------------------------------------------------------------------
  // Send
  // ---------------------------------------------------------------------------
  send(): void {
    const text = this.inputText.trim();
    if (!text || this.loading || this.isAwaitingReview) return;

    console.log('[send] Sending message with mode:', this.chatMode);

    this.messages.push({ role: 'user', text });
    this.inputText = '';
    this.loading = true;
    this.isStreaming = true;
    this.streamingBlocks = [];
    this.focusInput();

    this.streamSub = this.chatService
      .sendMessageStream(text, this.threadId, this.chatMode)
      .subscribe({
      next: event => this.handleSseEvent(event),
      error: err => this.handleStreamError(err),
      complete: () => { this.loading = false; this.cdr.detectChanges(); },
    });
  }

  // ---------------------------------------------------------------------------
  // Plan review actions
  // ---------------------------------------------------------------------------
  approvePlan(): void {
    this.isAwaitingReview = false;
    this.showReviseInput = false;
    this.loading = true;
    this.isStreaming = true;
    // Keep existing streamingBlocks — execution continues from where it paused

    this.streamSub = this.chatService
      .reviewPlan(this.threadId, this.pendingRequestId, 'approve')
      .subscribe({
        next: event => this.handleSseEvent(event),
        error: err => this.handleStreamError(err),
        complete: () => { this.loading = false; this.cdr.detectChanges(); },
      });
  }

  revisePlan(): void {
    if (!this.reviewFeedback.trim()) return;
    const feedback = this.reviewFeedback;
    this.isAwaitingReview = false;
    this.showReviseInput = false;
    this.reviewFeedback = '';
    this.loading = true;
    this.isStreaming = true;
    this.streamingBlocks = [];   // clear — manager will re-plan from scratch

    this.streamSub = this.chatService
      .reviewPlan(this.threadId, this.pendingRequestId, 'revise', feedback)
      .subscribe({
        next: event => this.handleSseEvent(event),
        error: err => this.handleStreamError(err),
        complete: () => { this.loading = false; this.cdr.detectChanges(); },
      });
  }

  // ---------------------------------------------------------------------------
  // Event handling
  // ---------------------------------------------------------------------------
  private handleSseEvent(event: SseEvent): void {
    switch (event.type) {

      case 'status':
        this.statusText = event.text;
        this.addDashboardEvent('status', event.text, undefined, (event as any).timestamp, 'System');
        break;

      case 'orchestrator': {
        const oe = event as OrchestratorEvent;
        this.isReplanning = oe.event === 'replanned';
        this.statusText = oe.event === 'plan_created' ? '🧠 Plan created — executing…' : '🔁 Replanning — adjusting approach…';
        const title = oe.event === 'plan_created' ? 'Plan created' : 'Plan revised';
        this.addDashboardEvent('orchestrator', title, undefined, (event as any).timestamp, 'Manager');
        break;
      }

      case 'progress': {
        const pe = event as ProgressEvent;
        this.nextSpeaker = pe.next_speaker;
        this.instruction  = pe.instruction;
        if (pe.is_in_loop) {
          this.statusText = `⚠️ Stall detected — ${pe.stall_reason || 'adjusting approach…'}`;
        } else if (pe.is_satisfied) {
          this.statusText = '✅ Task complete — synthesising answer…';
        } else {
          this.statusText = pe.next_speaker
            ? `➡️ ${pe.next_speaker}: ${pe.instruction}`
            : pe.instruction;
        }
        this.addDashboardEvent(
          'progress',
          pe.next_speaker ? `Next: ${pe.next_speaker}` : 'Progress update',
          pe.instruction,
          (event as any).timestamp,
          pe.next_speaker || 'Manager',
        );
        break;
      }

      case 'agent_invoked':
        this.currentAgent = event.agent || '';
        this.addDashboardEvent('agent_invoked', `${event.agent} invoked`, undefined, event.timestamp, event.agent);
        break;

      case 'agent_output':
        if (event.new_speaker) {
          // New agent taking over — start a fresh block
          this.streamingBlocks = [
            ...this.streamingBlocks,
            { speakerName: event.executor_id, text: '' },
          ];
          this.addDashboardEvent('agent_output', `${event.executor_id} responding`, undefined, (event as any).timestamp, event.executor_id);
        } else if (event.text && this.streamingBlocks.length > 0) {
          // Append chunk to the current speaker's block
          const blocks = [...this.streamingBlocks];
          const last = blocks[blocks.length - 1];
          blocks[blocks.length - 1] = { ...last, text: last.text + event.text };
          this.streamingBlocks = blocks;
        }
        break;

      case 'tool_invoked':
        this.addDashboardEvent(
          'tool_invoked',
          `${event.tool} invoked`,
          event.query,
          event.timestamp,
          (event as any).agent || this.currentAgent || 'System',
          event.tool,
          event.query,
        );
        break;

      case 'tool_completed':
        this.addDashboardEvent(
          'tool_completed',
          `${event.tool} completed`,
          event.summary,
          event.timestamp,
          (event as any).agent || this.currentAgent || 'System',
          event.tool,
          event.query,
          event.summary,
          event.summary,
        );
        break;

      case 'tool_failed':
        this.addDashboardEvent(
          'tool_failed',
          `${event.tool} failed`,
          event.error,
          event.timestamp,
          (event as any).agent || this.currentAgent || 'System',
          event.tool,
          event.query,
        );
        break;

      case 'plan_review':
        // Pause execution — show the plan review gate
        this.pendingPlanText = event.plan;
        this.pendingRequestId = event.request_id;
        this.isAwaitingReview = true;
        this.isStreaming = false;
        this.loading = false;
        this.addDashboardEvent('plan_review', 'Plan review required', 'Awaiting your approval', (event as any).timestamp, 'Manager');
        break;

      case 'complete':
        this.messages.push({ role: 'assistant', text: event.reply });
        this.streamingBlocks = [];
        this.statusText = '';
        this.isReplanning = false;
        this.nextSpeaker = '';
        this.instruction = '';
        this.currentAgent = '';
        this.isStreaming = false;
        this.addDashboardEvent('complete', 'Response complete', undefined, (event as any).timestamp, 'System');
        this.focusInput();
        break;

      case 'error':
        this.messages.push({ role: 'assistant', text: `Error: ${event.detail}` });
        this.streamingBlocks = [];
        this.statusText = '';
        this.isReplanning = false;
        this.currentAgent = '';
        this.isStreaming = false;
        this.loading = false;
        this.addDashboardEvent('error', 'Stream error', event.detail, (event as any).timestamp, 'System');
        break;
    }
    this.cdr.detectChanges();
  }

  private handleStreamError(err: Error): void {
    this.messages.push({ role: 'assistant', text: `Error: ${err.message}` });
    this.streamingBlocks = [];
    this.statusText = '';
    this.isReplanning = false;
    this.nextSpeaker = '';
    this.instruction = '';
    this.currentAgent = '';
    this.isStreaming = false;
    this.isAwaitingReview = false;
    this.loading = false;
    this.addDashboardEvent('error', 'Stream error', err.message, undefined, 'System');
    this.cdr.detectChanges();
  }

  private addDashboardEvent(
    type: string,
    title: string,
    detail?: string,
    timestamp?: number,
    agent?: string,
    tool?: string,
    query?: string,
    summary?: string,
    fullOutput?: string,
  ): void {
    const ts = timestamp ?? Date.now() / 1000;
    const newEvent: DashboardEvent = {
      type,
      title,
      detail,
      timestamp: ts,
      agent,
      tool,
      query,
      summary,
      fullOutput,
      mode: this.chatMode,
    };
    this.dashboardEvents = [newEvent, ...this.dashboardEvents].slice(0, 200);
  }

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------
  onKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      this.send();
    }
  }

  private scrollToBottom(): void {
    try {
      const el = this.messageList?.nativeElement;
      if (el) el.scrollTop = el.scrollHeight;
    } catch {}
  }

  private focusInput(): void {
    setTimeout(() => this.chatInput?.nativeElement?.focus(), 0);
  }
}

