import { Component, OnInit, OnDestroy } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ChatComponent } from './chat/chat.component';
import { MsalService, MsalBroadcastService } from '@azure/msal-angular';
import { InteractionStatus } from '@azure/msal-browser';
import { Subject } from 'rxjs';
import { filter, takeUntil } from 'rxjs/operators';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule, ChatComponent],
  template: `
    <ng-container *ngIf="isAuthenticated; else loginView">
      <app-chat />
    </ng-container>
    <ng-template #loginView>
      <div class="login-shell">
        <h1>Python Chat</h1>
        <p>Sign in with your Microsoft account to continue.</p>
        <button (click)="login()" [disabled]="authInProgress">Sign in</button>
      </div>
    </ng-template>
  `,
  styles: [`
    .login-shell {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      height: 100vh;
      font-family: sans-serif;
      gap: 1rem;
    }
    button {
      padding: 0.6rem 1.4rem;
      font-size: 1rem;
      cursor: pointer;
      border-radius: 4px;
      border: 1px solid #0078d4;
      background: #0078d4;
      color: #fff;
    }
    button:disabled { opacity: 0.5; cursor: default; }
  `],
})
export class AppComponent implements OnInit, OnDestroy {
  isAuthenticated = false;
  authInProgress = false;
  private readonly _destroying$ = new Subject<void>();

  constructor(
    private msalService: MsalService,
    private msalBroadcastService: MsalBroadcastService,
  ) {}

  ngOnInit(): void {
    // Complete any pending redirect — must be called on every page load
    this.msalService.handleRedirectObservable().subscribe();

    // Track auth interaction state so we can disable the button while a
    // redirect is in flight
    this.msalBroadcastService.inProgress$
      .pipe(
        filter(status => status !== InteractionStatus.None),
        takeUntil(this._destroying$),
      )
      .subscribe(() => { this.authInProgress = true; });

    // Update isAuthenticated whenever the interaction completes
    this.msalBroadcastService.inProgress$
      .pipe(
        filter(status => status === InteractionStatus.None),
        takeUntil(this._destroying$),
      )
      .subscribe(() => {
        this.authInProgress = false;
        this.isAuthenticated = this.msalService.instance.getAllAccounts().length > 0;
      });
  }

  login(): void {
    this.msalService.loginRedirect();
  }

  ngOnDestroy(): void {
    this._destroying$.next();
    this._destroying$.complete();
  }
}
