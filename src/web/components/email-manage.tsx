import { useState } from 'react';
import type { ChannelDiagnostics, ChannelSetupSummary } from '../../shared/contracts';
import type { ChannelChecks } from '../lib/api';
import { formatFullDateTime } from '../lib/date-format';
import {
  emailSecurityLabel,
  formatEmailPolicySummary,
  formatEmailRejectedSummary,
  formatRelativeEmailTime,
  latestEmailReceivedAt,
  type EmailChannelInput,
  type EmailSenderPolicyDraft,
} from '../lib/email-channel';
import { EmailSenderPolicyEditor } from './email-sender-policy';
import { EmailServerForm } from './email-server-form';
import {
  AlertCircle,
  ArrowLeft,
  CircleCheck,
  Envelope,
  LoaderCircle,
  RefreshCw,
  ShieldCheck,
  Unlink,
} from './icons';
import { Tooltip } from './tooltip';
import { Button, DialogDescription, DialogTitle, Notice } from './ui';

type View = 'overview' | 'senders' | 'servers';

function focusOnMount(node: HTMLElement | null) {
  node?.focus({ preventScroll: true });
}

export function EmailReceivedAt({ at }: { at: string }) {
  return (
    <Tooltip content={formatFullDateTime(at)}>
      <span>{formatRelativeEmailTime(at)}</span>
    </Tooltip>
  );
}

export function EmailManage({
  setup,
  available,
  liveError,
  lastMessageAt,
  diagnostics,
  busy,
  ready,
  error,
  checks,
  manageTitleRef,
  onSaveServers,
  onSavePolicy,
  onReconnect,
  onDisconnect,
  onClearFeedback,
}: {
  setup: ChannelSetupSummary;
  available?: boolean;
  liveError?: string;
  lastMessageAt?: string | null;
  diagnostics?: ChannelDiagnostics;
  busy: boolean;
  ready: boolean;
  error: string;
  checks: ChannelChecks | null;
  manageTitleRef: React.RefObject<HTMLHeadingElement | null>;
  onSaveServers(payload: EmailChannelInput): Promise<boolean>;
  onSavePolicy(payload: EmailSenderPolicyDraft): Promise<boolean>;
  onReconnect(): void;
  onDisconnect(): void;
  onClearFeedback(): void;
}) {
  const email = setup.email;
  const [view, setView] = useState<View>('overview');
  const [returnTo, setReturnTo] = useState<View>('overview');
  const [policy, setPolicy] = useState<EmailSenderPolicyDraft | null>(null);

  function show(next: View) {
    onClearFeedback();
    if (next === 'overview') setReturnTo(view);
    setView(next);
  }

  async function savePolicy(event: React.FormEvent) {
    event.preventDefault();
    if (policy && (await onSavePolicy(policy))) show('overview');
  }

  if (email && view !== 'overview') {
    const saved: EmailSenderPolicyDraft = {
      ownerEmails: email.ownerEmails,
      senderMode: email.senderMode,
      allowlist: email.allowlist,
      denylist: email.denylist,
    };
    return (
      <>
        <div className="email-subview-header">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => show('overview')}
          >
            <ArrowLeft size={16} aria-hidden="true" />
            Back
          </Button>
          <DialogTitle ref={focusOnMount} tabIndex={-1}>
            {view === 'senders' ? 'Edit senders' : 'Mail servers'}
          </DialogTitle>
        </div>
        {view === 'senders' && policy ? (
          <>
            <DialogDescription>
              Changes apply right away. No mail password needed.
            </DialogDescription>
            {error && (
              <div data-analytics-private>
                <Notice>{error}</Notice>
              </div>
            )}
            <form className="email-form" onSubmit={(event) => void savePolicy(event)}>
              <EmailSenderPolicyEditor value={policy} onChange={setPolicy} disabled={busy} />
              <div className="channel-wizard-actions">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => show('overview')}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={
                    busy ||
                    !ready ||
                    !policy.ownerEmails.length ||
                    JSON.stringify(policy) === JSON.stringify(saved)
                  }
                >
                  {busy ? 'Saving…' : 'Save senders'}
                </Button>
              </div>
            </form>
          </>
        ) : (
          <>
            <DialogDescription>
              Update IMAP or SMTP settings. Saved passwords are kept unless you change the host or
              username.
            </DialogDescription>
            <EmailServerForm
              key={JSON.stringify(email)}
              initial={email}
              busy={busy}
              ready={ready}
              error={error}
              checks={checks}
              onCancel={() => show('overview')}
              onSubmit={(payload) =>
                void onSaveServers(payload).then((ok) => ok && show('overview'))
              }
            />
          </>
        )}
      </>
    );
  }

  const connecting =
    setup.connectionState === 'connecting' || setup.connectionState === 'disconnected';
  const failed = available === false || setup.connectionState === 'failed';
  const receivedAt = latestEmailReceivedAt(lastMessageAt, diagnostics);
  const dropSummary = formatEmailRejectedSummary(diagnostics, 'detail');

  return (
    <>
      <div className="dialog-heading app-manage-heading">
        <img src="/logos/email.svg" alt="" width={28} height={28} />
        <DialogTitle ref={manageTitleRef} tabIndex={-1}>
          Email
        </DialogTitle>
      </div>

      <div className="compact-account" data-analytics-private>
        <span className="app-account-avatar" aria-hidden="true">
          <Envelope size={18} />
        </span>
        <div className="compact-account-details">
          <span className="compact-account-name">
            {email?.address || setup.accountHandle || 'Email mailbox'}
          </span>
          {email && (
            <span className="compact-account-email">
              {email.imapHost}:{email.imapPort} · {emailSecurityLabel(email.imapSecurity)}
              {email.imapFolder !== 'INBOX' && ` · Folder: ${email.imapFolder}`}
            </span>
          )}
          <span
            className="app-account-status"
            data-attention={connecting || failed ? '' : undefined}
          >
            {connecting ? (
              <LoaderCircle size={12} className="spin" aria-hidden="true" />
            ) : failed ? (
              <AlertCircle size={12} aria-hidden="true" />
            ) : (
              <CircleCheck size={12} aria-hidden="true" />
            )}
            {connecting ? 'Connecting…' : failed ? 'Connection failed' : 'Connected'}
          </span>
        </div>
      </div>

      {(liveError || error) && (
        <div data-analytics-private>
          <Notice>{liveError || error}</Notice>
        </div>
      )}

      {email && (
        <div className="email-overview-cards">
          <div className="email-overview-row">
            <div className="email-overview-meta">
              <div className="email-overview-title">
                <strong>Senders</strong>
                <span className="email-policy-badge">
                  {email.senderMode === 'denylist' ? 'Denylist' : 'Allowlist'}
                </span>
              </div>
              <span>{formatEmailPolicySummary(email)}</span>
              {email.ownerEmails.length > 0 && (
                <span className="email-overview-mono" data-analytics-private>
                  Owner: {email.ownerEmails[0]}
                  {email.ownerEmails.length > 1 && ` +${email.ownerEmails.length - 1} more`}
                </span>
              )}
            </div>
            {!setup.managed && (
              <Button
                ref={returnTo === 'senders' ? focusOnMount : undefined}
                variant="outline"
                size="sm"
                disabled={busy || !ready}
                onClick={() => {
                  setPolicy({
                    ownerEmails: email.ownerEmails,
                    senderMode: email.senderMode,
                    allowlist: email.allowlist,
                    denylist: email.denylist,
                  });
                  show('senders');
                }}
              >
                Edit senders
              </Button>
            )}
          </div>

          <div className="email-overview-row">
            <div className="email-overview-meta">
              <div className="email-overview-title">
                <strong>Mail servers</strong>
                {email.smtpSeparate && <span className="email-policy-badge">Separate relay</span>}
              </div>
              <span className="email-overview-mono" data-analytics-private>
                IMAP · {email.imapHost}:{email.imapPort} ({emailSecurityLabel(email.imapSecurity)})
              </span>
              <span className="email-overview-mono" data-analytics-private>
                {email.smtpSeparate
                  ? `SMTP · ${email.smtpHost}:${email.smtpPort} (${emailSecurityLabel(email.smtpSecurity)} · ${email.smtpAuth ? 'Auth on' : 'No auth'})`
                  : `SMTP · Same server (${email.smtpPort} · ${emailSecurityLabel(email.smtpSecurity)})`}
              </span>
              {email.smtpSeparate && email.fromAddress !== email.address && (
                <span className="email-overview-mono" data-analytics-private>
                  From: {email.fromAddress} · Reply-To: {email.replyTo || email.address}
                </span>
              )}
            </div>
            {!setup.managed && (
              <Button
                ref={returnTo === 'servers' ? focusOnMount : undefined}
                variant="outline"
                size="sm"
                disabled={busy || !ready}
                onClick={() => show('servers')}
              >
                Mail servers
              </Button>
            )}
          </div>
        </div>
      )}

      {setup.managed && (
        <p className="email-managed-note">
          Email is managed by your server environment. Update its settings there and restart Nod.
        </p>
      )}

      <div className="email-activity-strip">
        <span>{receivedAt ? <EmailReceivedAt at={receivedAt} /> : 'No emails received yet.'}</span>
        {dropSummary && (
          <span className="email-activity-drops">
            <ShieldCheck size={13} aria-hidden="true" />
            {dropSummary}
          </span>
        )}
        {diagnostics?.uidplusUnsupported && (
          <span>IMAP server lacks UIDPLUS; using header fallback for reply matching.</span>
        )}
      </div>

      <div className="email-overview-footer">
        {!setup.managed ? (
          <Button
            variant="ghost"
            size="sm"
            className="email-disconnect-btn"
            data-channel-disconnect
            disabled={busy}
            onClick={onDisconnect}
          >
            <Unlink size={14} aria-hidden="true" />
            Disconnect
          </Button>
        ) : (
          <span />
        )}
        <Button variant="outline" size="sm" disabled={busy} onClick={onReconnect}>
          <RefreshCw size={14} className={busy ? 'spin' : undefined} aria-hidden="true" />
          Reconnect
        </Button>
      </div>
    </>
  );
}
