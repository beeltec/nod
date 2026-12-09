import { useEffect, useRef, useState } from 'react';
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
  type EmailPolicyPatchInput,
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

type EmailManageView = 'overview' | 'senders' | 'servers';

export interface EmailManageProps {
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
  onSavePolicy(payload: EmailPolicyPatchInput): Promise<{ ok: boolean; error?: string }>;
  onReconnect(): Promise<boolean>;
  onDisconnect(): void;
  onClearFeedback(): void;
}

function sameList(first: string[], second: string[]) {
  return first.length === second.length && first.every((value, index) => value === second[index]);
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
}: EmailManageProps) {
  const email = setup.email;
  const [view, setView] = useState<EmailManageView>('overview');
  const [reconnecting, setReconnecting] = useState(false);
  const [policyError, setPolicyError] = useState('');
  const [policyDraft, setPolicyDraft] = useState<EmailSenderPolicyDraft>(() => ({
    ownerEmails: email?.ownerEmails ?? [],
    senderMode: email?.senderMode ?? 'allowlist',
    allowlist: email?.allowlist ?? [],
    denylist: email?.denylist ?? [],
  }));

  const previousView = useRef<EmailManageView>('overview');
  const subviewHeadingRef = useRef<HTMLHeadingElement>(null);
  const sendersBtnRef = useRef<HTMLButtonElement>(null);
  const serversBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const prev = previousView.current;
    previousView.current = view;
    if (prev === view) return;
    if (view === 'senders' || view === 'servers') {
      subviewHeadingRef.current?.focus({ preventScroll: true });
    } else if (prev === 'senders') {
      sendersBtnRef.current?.focus({ preventScroll: true });
    } else if (prev === 'servers') {
      serversBtnRef.current?.focus({ preventScroll: true });
    }
  }, [view]);

  function openSenders() {
    if (!email) return;
    setPolicyDraft({
      ownerEmails: [...email.ownerEmails],
      senderMode: email.senderMode,
      allowlist: [...email.allowlist],
      denylist: [...email.denylist],
    });
    setPolicyError('');
    onClearFeedback();
    setView('senders');
  }

  function openServers() {
    onClearFeedback();
    setView('servers');
  }

  function backToOverview() {
    setPolicyError('');
    onClearFeedback();
    setView('overview');
  }

  async function handleReconnect() {
    if (busy || reconnecting) return;
    setReconnecting(true);
    try {
      await onReconnect();
    } finally {
      setReconnecting(false);
    }
  }

  async function handleSavePolicy(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !ready) return;
    if (policyDraft.ownerEmails.length === 0) {
      setPolicyError('Keep at least one owner email address.');
      return;
    }
    setPolicyError('');
    const result = await onSavePolicy(policyDraft);
    if (result.ok) {
      backToOverview();
    } else if (result.error) {
      setPolicyError(result.error);
    }
  }

  if (view === 'senders' && email) {
    const policyDirty =
      policyDraft.senderMode !== email.senderMode ||
      !sameList(policyDraft.ownerEmails, email.ownerEmails) ||
      !sameList(policyDraft.allowlist, email.allowlist) ||
      !sameList(policyDraft.denylist, email.denylist);

    return (
      <>
        <div className="email-subview-header">
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={backToOverview}>
            <ArrowLeft size={16} aria-hidden="true" />
            Back
          </Button>
          <DialogTitle ref={subviewHeadingRef} tabIndex={-1}>
            Edit senders
          </DialogTitle>
        </div>
        <DialogDescription>Changes apply right away. No mail password needed.</DialogDescription>
        {(policyError || error) && (
          <div data-analytics-private>
            <Notice>{policyError || error}</Notice>
          </div>
        )}
        <form className="email-form" onSubmit={(event) => void handleSavePolicy(event)}>
          <EmailSenderPolicyEditor
            value={policyDraft}
            onChange={(next) => {
              setPolicyDraft(next);
              setPolicyError('');
            }}
            disabled={busy}
          />
          <div className="channel-wizard-actions">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={backToOverview}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={busy || !ready || !policyDirty || policyDraft.ownerEmails.length === 0}
            >
              {busy ? 'Saving…' : 'Save senders'}
            </Button>
          </div>
        </form>
      </>
    );
  }

  if (view === 'servers' && email) {
    return (
      <>
        <div className="email-subview-header">
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={backToOverview}>
            <ArrowLeft size={16} aria-hidden="true" />
            Back
          </Button>
          <DialogTitle ref={subviewHeadingRef} tabIndex={-1}>
            Mail servers
          </DialogTitle>
        </div>
        <DialogDescription>
          Update IMAP or SMTP settings. Saved passwords are kept unless you change the host or
          username.
        </DialogDescription>
        <EmailServerForm
          mode="edit"
          initial={email}
          busy={busy}
          ready={ready}
          error={error}
          checks={checks}
          onCancel={backToOverview}
          onSubmit={async (payload) => {
            const ok = await onSaveServers(payload);
            if (ok) backToOverview();
            return ok;
          }}
        />
      </>
    );
  }

  const connecting =
    setup.connectionState === 'connecting' || setup.connectionState === 'disconnected';
  const failed = available === false || setup.connectionState === 'failed';
  const receivedAt = latestEmailReceivedAt(lastMessageAt, diagnostics);
  const dropSummary = formatEmailRejectedSummary(diagnostics, 'detail');
  const showSeparateIdentity = Boolean(
    email?.smtpSeparate &&
    email.fromAddress &&
    email.fromAddress.toLowerCase() !== email.address.toLowerCase(),
  );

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
              {email.imapFolder && email.imapFolder !== 'INBOX'
                ? ` · Folder: ${email.imapFolder}`
                : ''}
            </span>
          )}
          <span
            className="app-account-status"
            data-attention={connecting || failed ? '' : undefined}
          >
            {connecting ? (
              <>
                <LoaderCircle size={12} className="spin" aria-hidden="true" />
                Connecting…
              </>
            ) : failed ? (
              <>
                <AlertCircle size={12} aria-hidden="true" />
                Connection failed
              </>
            ) : (
              <>
                <CircleCheck size={12} aria-hidden="true" />
                Connected
              </>
            )}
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
              <span>
                {formatEmailPolicySummary({
                  ownerEmails: email.ownerEmails,
                  senderMode: email.senderMode,
                  allowlist: email.allowlist,
                  denylist: email.denylist,
                })}
              </span>
              {email.ownerEmails.length > 0 && (
                <span className="email-overview-mono" data-analytics-private>
                  Owner: {email.ownerEmails[0]}
                  {email.ownerEmails.length > 1 ? ` +${email.ownerEmails.length - 1} more` : ''}
                </span>
              )}
            </div>
            {!setup.managed && (
              <Button
                ref={sendersBtnRef}
                variant="outline"
                size="sm"
                disabled={busy || !ready}
                onClick={openSenders}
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
              {showSeparateIdentity && (
                <span className="email-overview-mono" data-analytics-private>
                  From: {email.fromAddress} · Reply-To: {email.replyTo || email.address}
                </span>
              )}
            </div>
            {!setup.managed && (
              <Button
                ref={serversBtnRef}
                variant="outline"
                size="sm"
                disabled={busy || !ready}
                onClick={openServers}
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
        {receivedAt ? (
          <span>
            <Tooltip content={formatFullDateTime(receivedAt)}>
              <span>{formatRelativeEmailTime(receivedAt)}</span>
            </Tooltip>
          </span>
        ) : (
          <span>No emails received yet.</span>
        )}
        {dropSummary && (
          <span className="email-activity-drops">
            <ShieldCheck size={13} aria-hidden="true" />
            {dropSummary}
          </span>
        )}
        {(diagnostics?.uidplusUnsupported || email?.uidplusSupported === false) && (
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
            disabled={busy || reconnecting}
            onClick={onDisconnect}
          >
            <Unlink size={14} aria-hidden="true" />
            Disconnect
          </Button>
        ) : (
          <span />
        )}
        <Button
          variant="outline"
          size="sm"
          disabled={busy || reconnecting}
          onClick={() => void handleReconnect()}
        >
          <RefreshCw size={14} className={reconnecting ? 'spin' : undefined} aria-hidden="true" />
          {reconnecting ? 'Reconnecting…' : 'Reconnect'}
        </Button>
      </div>
    </>
  );
}
