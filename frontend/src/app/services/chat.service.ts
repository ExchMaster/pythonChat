import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../environments/environment';

export interface ChatRequest {
  message: string;
  thread_id: string;
}

export interface ChatResponse {
  reply: string;
  thread_id: string;
}

@Injectable({ providedIn: 'root' })
export class ChatService {
  private readonly apiUrl = `${environment.apiConfig.uri}/chat`;

  constructor(private http: HttpClient) {}

  sendMessage(message: string, threadId: string): Observable<ChatResponse> {
    const body: ChatRequest = { message, thread_id: threadId };
    return this.http.post<ChatResponse>(this.apiUrl, body);
  }
}
