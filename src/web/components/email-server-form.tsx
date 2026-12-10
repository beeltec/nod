import { useState } from 'react';
import { Collapsible } from '@base-ui/react/collapsible';
import type { EmailChannelSummary } from '../../shared/contracts';
import { normalizeEmailAddress, type EmailSecurityMode } from '../../shared/email-policy';
import type { ChannelCheckResult, ChannelChecks } from '../lib/api';
import {
  defaultEmailPort,
  emailSecurityLabel,
  emailSecurityOptions,
  type EmailChannelInput,
  type EmailSenderPolicyDraft,
} from '../lib/email-channel';
import { EmailSenderPolicyEditor } from './email-sender-policy';
import { AlertCircle, ChevronRight, CircleCheck, CircleDashed, LoaderCircle } from './icons';
import { Button, Field, Input, Notice, Select, Switch } from './ui';

interface Server {
  host: string;
  port: string;
  security: EmailSecurityMode;
}

function draftFrom(initial?: EmailChannelSummary) {
  return {
    address: initial?.address ?? '',
    imap: {
      host: initial?.imapHost ?? '',
      port: String(initial?.imapPort ?? 993),
      security: initial?.imapSecurity ?? 'tls',
    } as Server,
    imapUser: initial?.imapUser ?? '',
    imapPassword: '',
    imapFolder: initial?.imapFolder ?? 'INBOX',
    maxOutboundMb: String(initial?.maxOutboundMb ?? 20),
    smtpSeparate: initial?.smtpSeparate ?? false,
    smtp: {
      host: initial?.smtpSeparate ? initial.smtpHost : '',
      port: String(initial?.smtpPort ?? 587),
      security: initial?.smtpSecurity ?? 'starttls',
    } as Server,
    smtpAuth: initial?.smtpAuth ?? true,
    smtpUser: initial?.smtpUser ?? '',
    smtpPassword: '',
    fromName: initial?.fromName ?? '',
    fromAddress:
      initial?.smtpSeparate && initial.fromAddress !== initial.address ? initial.fromAddress : '',
    replyToCustom: Boolean(initial?.replyTo && initial.replyTo !== initial.address),
    replyTo: initial?.replyTo ?? '',
  };
}

function ServerFields({
  protocol,
  withHost,
  value,
  busy,
  onChange,
}: {
  protocol: 'imap' | 'smtp';
  withHost: boolean;
  value: Server;
  busy: boolean;
  onChange(next: Server): void;
}) {
  return (
    <div className={withHost ? 'email-server-row' : 'email-field-pair'}>
      {withHost && (
        <Field label={`${protocol.toUpperCase()} host`}>
          <Input
            required
            spellCheck={false}
            placeholder={`${protocol}.example.com`}
            value={value.host}
            onChange={(event) => onChange({ ...value, host: event.target.value })}
          />
        </Field>
      )}
      <Field label={withHost ? 'Port' : 'SMTP port'}>
        <Input
          inputMode="numeric"
          pattern="[0-9]{1,5}"
          required
          value={value.port}
          onChange={(event) => onChange({ ...value, port: event.target.value })}
        />
      </Field>
      <Field label="Security">
        <Select
          className="input"
          options={emailSecurityOptions}
          value={value.security}
          disabled={busy}
          onValueChange={(security) =>
            onChange({
              ...value,
              security,
              port:
                value.port === String(defaultEmailPort(protocol, value.security))
                  ? String(defaultEmailPort(protocol, security))
                  : value.port,
            })
          }
        />
      </Field>
    </div>
  );
}

const checkStates = {
  checking: { Icon: LoaderCircle, text: 'Checking…' },
  passed: { Icon: CircleCheck, text: 'Passed' },
  failed: { Icon: AlertCircle, text: 'Failed' },
  pending: { Icon: CircleDashed, text: 'Not checked' },
};

function CheckRow({
  label,
  server,
  busy,
  check,
}: {
  label: string;
  server: Server;
  busy: boolean;
  check?: ChannelCheckResult;
}) {
  const state = busy ? 'checking' : !check ? 'pending' : check.ok ? 'passed' : 'failed';
  const { Icon, text } = checkStates[state];
  return (
    <div className="email-check-row" data-state={state}>
      <Icon size={14} className={busy ? 'spin' : undefined} aria-hidden="true" />
      <span className="email-check-label">
        <span>{label}</span>
        {server.host.trim() && (
          <span className="email-check-host">
            {server.host.trim()}:{server.port.trim()}
          </span>
        )}
      </span>
      <span className="email-check-status">{text}</span>
      {state === 'failed' && check?.detail && (
        <div className="email-check-error">{check.detail}</div>
      )}
    </div>
  );
}

export function EmailServerForm({
  initial,
  defaultOwnerEmail = '',
  busy,
  ready,
  error,
  checks,
  onCancel,
  onSubmit,
}: {
  initial?: EmailChannelSummary;
  defaultOwnerEmail?: string;
  busy: boolean;
  ready: boolean;
  error: string;
  checks: ChannelChecks | null;
  onCancel(): void;
  onSubmit(payload: EmailChannelInput): void;
}) {
  const [draft, setDraft] = useState(() => draftFrom(initial));
  const [primaryOwner, setPrimaryOwner] = useState(
    () => normalizeEmailAddress(defaultOwnerEmail) ?? '',
  );
  const [policyOpen, setPolicyOpen] = useState(false);
  const [policy, setPolicy] = useState<EmailSenderPolicyDraft>(() => ({
    ownerEmails: primaryOwner ? [primaryOwner] : [],
    senderMode: 'allowlist',
    allowlist: [],
    denylist: [],
  }));
  const [formError, setFormError] = useState('');
  const update = (patch: Partial<typeof draft>) => {
    setFormError('');
    setDraft((current) => ({ ...current, ...patch }));
  };

  const keepImapPassword = Boolean(
    initial &&
    draft.imap.host.trim().toLowerCase() === initial.imapHost.toLowerCase() &&
    draft.imapUser.trim() === initial.imapUser,
  );
  const savedSmtpPassword = Boolean(initial?.smtpSeparate && initial.smtpAuth && initial.smtpUser);
  const keepSmtpPassword = Boolean(
    savedSmtpPassword &&
    draft.smtp.host.trim().toLowerCase() === initial?.smtpHost.toLowerCase() &&
    draft.smtpUser.trim() === initial?.smtpUser,
  );
  const address = draft.address.trim();
  const fromAddress = draft.fromAddress.trim();
  const showReplyTo =
    draft.smtpSeparate &&
    Boolean(fromAddress) &&
    fromAddress.toLowerCase() !== address.toLowerCase();
  const dirty = !initial || JSON.stringify(draft) !== JSON.stringify(draftFrom(initial));
  const smtpServer = draft.smtpSeparate ? draft.smtp : { ...draft.smtp, host: draft.imap.host };
  const legDetail = Boolean(checks?.imap?.detail || checks?.smtp?.detail);
  const extraOwners = policy.ownerEmails.length - 1;
  const ruleCount = policy[policy.senderMode].length;

  function togglePolicy(open: boolean) {
    const owner = normalizeEmailAddress(primaryOwner);
    if (!open) setPrimaryOwner(policy.ownerEmails[0] ?? '');
    else if (owner || !primaryOwner.trim()) {
      const rest = policy.ownerEmails.slice(1).filter((item) => item !== owner);
      setPolicy({ ...policy, ownerEmails: owner ? [owner, ...rest] : rest });
    }
    setPolicyOpen(open);
  }

  function problem(ownerEmails: string[]) {
    const port = (value: string) => /^\d{1,5}$/.test(value) && +value >= 1 && +value <= 65535;
    const mb = Number(draft.maxOutboundMb.trim());
    if (!port(draft.imap.port.trim())) return 'IMAP port must be between 1 and 65535.';
    if (!port(draft.smtp.port.trim())) return 'SMTP port must be between 1 and 65535.';
    if (!Number.isInteger(mb) || mb < 1 || mb > 100)
      return 'Max outbound email size must be between 1 and 100 MB.';
    if (!normalizeEmailAddress(ownerEmails[0] ?? ''))
      return 'Add at least one valid email address for yourself.';
    return '';
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !ready) return;
    const senders: EmailSenderPolicyDraft = initial ?? {
      ...policy,
      ownerEmails: policyOpen
        ? policy.ownerEmails
        : [primaryOwner.trim(), ...policy.ownerEmails.slice(1)],
    };
    const message = problem(senders.ownerEmails);
    setFormError(message);
    if (message) return;
    onSubmit({
      address,
      imapHost: draft.imap.host.trim(),
      imapPort: Number(draft.imap.port),
      imapSecurity: draft.imap.security,
      imapUser: draft.imapUser.trim(),
      ...(draft.imapPassword && { imapPassword: draft.imapPassword }),
      imapFolder: draft.imapFolder.trim() || 'INBOX',
      smtpSeparate: draft.smtpSeparate,
      smtpPort: Number(draft.smtp.port),
      smtpSecurity: draft.smtp.security,
      ...(draft.smtpSeparate && {
        smtpHost: draft.smtp.host.trim(),
        smtpAuth: draft.smtpAuth,
        ...(draft.smtpAuth && {
          smtpUser: draft.smtpUser.trim(),
          ...(draft.smtpPassword && { smtpPassword: draft.smtpPassword }),
        }),
        ...(fromAddress && { fromAddress }),
        ...(showReplyTo && draft.replyToCustom && { replyTo: draft.replyTo.trim() }),
      }),
      ...(draft.fromName.trim() && { fromName: draft.fromName.trim() }),
      maxOutboundMb: Number(draft.maxOutboundMb),
      ownerEmails: senders.ownerEmails,
      senderMode: senders.senderMode,
      allowlist: senders.allowlist,
      denylist: senders.denylist,
      ...(initial?.trustedAuthservId && { trustedAuthservId: initial.trustedAuthservId }),
      ...(initial?.allowUnauthenticatedLocal && { allowUnauthenticatedLocal: true }),
    });
  }

  const fromName = (
    <Field label="From display name">
      <Input
        placeholder="Nod"
        value={draft.fromName}
        onChange={(event) => update({ fromName: event.target.value })}
      />
    </Field>
  );

  return (
    <form data-analytics-private onSubmit={submit}>
      <fieldset className="email-form" disabled={busy}>
        <section className="email-section">
          <div className="email-section-heading">Inbound mailbox (IMAP)</div>
          <Field label="Mailbox address">
            <Input
              type="email"
              required
              autoFocus={!initial}
              spellCheck={false}
              placeholder="nod@example.com"
              value={draft.address}
              onChange={(event) => {
                const next = event.target.value;
                const user = draft.imapUser.trim();
                update({
                  address: next,
                  imapUser: !user || user === address ? next.trim() : draft.imapUser,
                });
              }}
            />
          </Field>
          <ServerFields
            protocol="imap"
            withHost
            value={draft.imap}
            busy={busy}
            onChange={(imap) => update({ imap })}
          />
          <div className="email-field-pair">
            <Field label="Username">
              <Input
                required
                spellCheck={false}
                autoComplete="username"
                placeholder="nod@example.com"
                value={draft.imapUser}
                onChange={(event) => update({ imapUser: event.target.value })}
              />
            </Field>
            <Field
              label="Password"
              hint={
                initial && !keepImapPassword
                  ? 'Enter the password for the updated host or username.'
                  : undefined
              }
            >
              <Input
                type="password"
                autoComplete="new-password"
                required={!keepImapPassword}
                placeholder={keepImapPassword ? 'Leave blank to keep' : 'Mailbox password'}
                value={draft.imapPassword}
                onChange={(event) => update({ imapPassword: event.target.value })}
              />
            </Field>
          </div>
          <Collapsible.Root>
            <Collapsible.Trigger className="email-disclosure-trigger">
              <ChevronRight size={14} aria-hidden="true" />
              <span>Advanced options</span>
              <span className="email-disclosure-meta">
                Folder: {draft.imapFolder.trim() || 'INBOX'}
              </span>
            </Collapsible.Trigger>
            <Collapsible.Panel className="email-disclosure-panel">
              <div className="email-field-pair">
                <Field label="Mailbox folder" hint="Folder Nod watches for incoming mail.">
                  <Input
                    spellCheck={false}
                    placeholder="INBOX"
                    value={draft.imapFolder}
                    onChange={(event) => update({ imapFolder: event.target.value })}
                  />
                </Field>
                <Field
                  label="Max outbound email size (MB)"
                  hint="Total encoded email limit including ~33% base64 attachment overhead (1–100)."
                >
                  <Input
                    inputMode="numeric"
                    pattern="[0-9]{1,3}"
                    required
                    value={draft.maxOutboundMb}
                    onChange={(event) => update({ maxOutboundMb: event.target.value })}
                  />
                </Field>
              </div>
            </Collapsible.Panel>
          </Collapsible.Root>
        </section>

        <section className="email-section">
          <fieldset className="channel-modes">
            <legend>Outbound sending (SMTP)</legend>
            <label>
              <input
                type="radio"
                name="email-smtp-mode"
                checked={!draft.smtpSeparate}
                onChange={() => update({ smtpSeparate: false })}
              />
              <span className="email-radio-copy">
                <span>Send through the same mail server</span>
                <small>
                  Uses your IMAP host and login over SMTP ({draft.smtp.port.trim()} ·{' '}
                  {emailSecurityLabel(draft.smtp.security)}).
                </small>
              </span>
            </label>
            <label>
              <input
                type="radio"
                name="email-smtp-mode"
                checked={draft.smtpSeparate}
                onChange={() => update({ smtpSeparate: true })}
              />
              <span className="email-radio-copy">
                <span>Use a separate SMTP relay</span>
                <small>Route replies through a different server or local relay.</small>
              </span>
            </label>
          </fieldset>

          {!draft.smtpSeparate ? (
            <Collapsible.Root>
              <Collapsible.Trigger className="email-disclosure-trigger">
                <ChevronRight size={14} aria-hidden="true" />
                <span>Customize SMTP port or From name</span>
              </Collapsible.Trigger>
              <Collapsible.Panel className="email-disclosure-panel">
                <ServerFields
                  protocol="smtp"
                  withHost={false}
                  value={draft.smtp}
                  busy={busy}
                  onChange={(smtp) => update({ smtp })}
                />
                {fromName}
              </Collapsible.Panel>
            </Collapsible.Root>
          ) : (
            <div className="email-subpanel">
              <ServerFields
                protocol="smtp"
                withHost
                value={draft.smtp}
                busy={busy}
                onChange={(smtp) => update({ smtp })}
              />
              <div className="email-switch-row">
                <div className="email-switch-copy">
                  <span className="field-label">Relay requires authentication</span>
                  <small>Turn off for trusted LAN relays without login.</small>
                </div>
                <Switch
                  checked={draft.smtpAuth}
                  aria-label="Relay requires authentication"
                  onCheckedChange={(smtpAuth) => update({ smtpAuth })}
                />
              </div>
              {draft.smtpAuth && (
                <div className="email-field-pair">
                  <Field label="SMTP username">
                    <Input
                      required
                      spellCheck={false}
                      autoComplete="off"
                      placeholder="relay-user"
                      value={draft.smtpUser}
                      onChange={(event) => update({ smtpUser: event.target.value })}
                    />
                  </Field>
                  <Field
                    label="SMTP password"
                    hint={
                      savedSmtpPassword && !keepSmtpPassword
                        ? 'Enter the password for the updated host or username.'
                        : undefined
                    }
                  >
                    <Input
                      type="password"
                      autoComplete="new-password"
                      required={!keepSmtpPassword}
                      placeholder={keepSmtpPassword ? 'Leave blank to keep' : 'Relay password'}
                      value={draft.smtpPassword}
                      onChange={(event) => update({ smtpPassword: event.target.value })}
                    />
                  </Field>
                </div>
              )}
              <div className="email-field-pair">
                {fromName}
                <Field label="From address">
                  <Input
                    type="email"
                    spellCheck={false}
                    placeholder={address || 'nod@example.com'}
                    value={draft.fromAddress}
                    onChange={(event) => update({ fromAddress: event.target.value })}
                  />
                </Field>
              </div>
              {showReplyTo && (
                <div className="email-reply-to-box">
                  <div className="email-reply-to-head">
                    <span>Reply-To</span>
                    <span className="email-policy-badge">
                      {draft.replyToCustom ? 'Custom' : 'Auto'}
                    </span>
                    <button
                      type="button"
                      className="email-reply-to-action"
                      onClick={() =>
                        update(
                          draft.replyToCustom
                            ? { replyToCustom: false, replyTo: '' }
                            : { replyToCustom: true, replyTo: draft.replyTo || address },
                        )
                      }
                    >
                      {draft.replyToCustom ? 'Use mailbox' : 'Edit'}
                    </button>
                  </div>
                  {draft.replyToCustom ? (
                    <Input
                      type="email"
                      required
                      spellCheck={false}
                      aria-label="Reply-To address"
                      placeholder={address || 'replies@example.com'}
                      value={draft.replyTo}
                      onChange={(event) => update({ replyTo: event.target.value })}
                    />
                  ) : (
                    <span className="email-reply-to-value">{address || 'Inbound mailbox'}</span>
                  )}
                  <span className="email-reply-to-hint">
                    {draft.replyToCustom
                      ? 'Replies return to this address instead of your inbound mailbox.'
                      : 'Replies return to your inbound mailbox so Nod stays in the thread.'}
                  </span>
                </div>
              )}
            </div>
          )}
        </section>

        {!initial && (
          <section className="email-section">
            <div className="email-section-heading">Who can email Nod</div>
            {!policyOpen && (
              <Field
                label="Your email address"
                hint={
                  extraOwners > 0
                    ? `Two-way chat with Nod. +${extraOwners} more owner ${extraOwners === 1 ? 'address' : 'addresses'} configured below.`
                    : 'Two-way chat with Nod. You can add more addresses or sender rules below.'
                }
              >
                <Input
                  type="email"
                  required
                  spellCheck={false}
                  placeholder="you@example.com"
                  value={primaryOwner}
                  onChange={(event) => setPrimaryOwner(event.target.value)}
                />
              </Field>
            )}
            <Collapsible.Root open={policyOpen} onOpenChange={togglePolicy}>
              <Collapsible.Trigger className="email-disclosure-trigger">
                <ChevronRight size={14} aria-hidden="true" />
                <span>Add more senders or change sender policy</span>
                {(ruleCount > 0 || policy.senderMode === 'denylist') && (
                  <span className="email-disclosure-meta">
                    {policy.senderMode === 'denylist' ? 'Denylist' : 'Allowlist'} · {ruleCount}
                  </span>
                )}
              </Collapsible.Trigger>
              <Collapsible.Panel className="email-disclosure-panel">
                <EmailSenderPolicyEditor value={policy} onChange={setPolicy} disabled={busy} />
              </Collapsible.Panel>
            </Collapsible.Root>
          </section>
        )}

        {(busy || checks) && !formError && (
          <div className="email-check-strip" aria-live="polite">
            <CheckRow label="Inbound (IMAP)" server={draft.imap} busy={busy} check={checks?.imap} />
            <CheckRow
              label="Outbound (SMTP)"
              server={smtpServer}
              busy={busy}
              check={checks?.smtp}
            />
          </div>
        )}

        {(formError || (error && !legDetail)) && <Notice>{formError || error}</Notice>}

        <div className="channel-wizard-actions">
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || !ready || !dirty}>
            {busy ? 'Verifying…' : initial ? 'Verify & save' : 'Verify & connect'}
          </Button>
        </div>
      </fieldset>
    </form>
  );
}
