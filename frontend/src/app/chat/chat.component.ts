import { Component, OnInit, AfterViewChecked, ViewChild, ElementRef, ChangeDetectorRef } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CommonModule } from '@angular/common';
import { ChatService } from '../services/chat.service';
import { NgZone } from '@angular/core';
import { MsalService } from '@azure/msal-angular';

export interface Message {
  role: 'user' | 'assistant';
  text: string;
}

@Component({
  selector: 'app-chat',
  imports: [CommonModule, FormsModule],
  templateUrl: './chat.component.html',
  styleUrl: './chat.component.css',
})
export class ChatComponent implements OnInit, AfterViewChecked {
  @ViewChild('messageList') private messageList!: ElementRef<HTMLElement>;
  @ViewChild('chatInput') private chatInput!: ElementRef<HTMLTextAreaElement>;

  messages: Message[] = [];
  inputText = '';
  loading = false;
  threadId = '';
  displayName = '';

  constructor(
    private chatService: ChatService,
    private ngZone: NgZone,
    private cdr: ChangeDetectorRef,
    private msalService: MsalService,
  ) {}

  logout(): void {
    this.msalService.logoutRedirect();
  }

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
  }

  ngAfterViewChecked(): void {
    this.scrollToBottom();
  }

  send(): void {
    const text = this.inputText.trim();
    if (!text || this.loading) return;

    this.messages.push({ role: 'user', text });
    this.inputText = '';
    this.loading = true;
    this.focusInput();

    this.chatService.sendMessage(text, this.threadId).subscribe({
      next: (res) => {
        this.messages.push({ role: 'assistant', text: res.reply });
        this.loading = false;
        this.cdr.detectChanges();
        this.focusInput();
      },
      error: (err) => {
        this.messages.push({ role: 'assistant', text: `Error: ${err.message}` });
        this.loading = false;
        this.cdr.detectChanges();
        this.focusInput();
      },
    });
  }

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
    this.ngZone.runOutsideAngular(() =>
      setTimeout(() => this.chatInput?.nativeElement?.focus(), 0)
    );
  }
}
