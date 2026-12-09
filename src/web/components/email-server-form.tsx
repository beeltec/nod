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

export interface EmailServerFormProps {
  mode: 'setup' | 'edit';
  initial?: EmailChannelSummary;
  defaultOwnerEmail?: string;
  busy: boolean;
  ready: boolean;
  error: string;
  checks: ChannelChecks | null;
  onCancel(): void;
  onSubmit(payload: EmailChannelInput): Promise<boolean>;
}

type CheckState = 'checking' | 'passed' | 'failed' | 'pending';

function checkRowState(verifying: boolean, check: ChannelCheckResult | undefined): CheckState {
  if (verifying) return 'checking';
  if (!check) return 'pending';
  return check.ok ? 'passed' : 'failed';
}

function checkStatusText(state: CheckState): string {
  if (state === 'checking') return 'Checking…';
  if (state === 'passed') return 'Passed';
  if (state === 'failed') return 'Failed';
  return 'Not checked';
}

function CheckIcon({ state }: { state: CheckState }) {
  if (state === 'checking') return <LoaderCircle size={14} className="spin" aria-hidden="true" />;
  if (state === 'passed') return <CircleCheck size={14} aria-hidden="true" />;
  if (state === 'failed') return <AlertCircle size={14} aria-hidden="true" />;
  return <CircleDashed size={14} aria-hidden="true" />;
}

function parsePortValue(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d{1,5}$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : null;
}

export function EmailServerForm({
  mode,
  initial,
  defaultOwnerEmail,
  busy,
  ready,
  error,
  checks,
  onCancel,
  onSubmit,
}: EmailServerFormProps) {
  const initialOwner =
    defaultOwnerEmail && normalizeEmailAddress(defaultOwnerEmail)
      ? normalizeEmailAddress(defaultOwnerEmail)!
      : '';

  const [address, setAddress] = useState(initial?.address ?? '');
  const [imapHost, setImapHost] = useState(initial?.imapHost ?? '');
  const [imapSecurity, setImapSecurity] = useState<EmailSecurityMode>(
    initial?.imapSecurity ?? 'tls',
  );
  const [imapPort, setImapPort] = useState(String(initial?.imapPort ?? 993));
  const [imapPortTouched, setImapPortTouched] = useState(Boolean(initial));
  const [imapUser, setImapUser] = useState(initial?.imapUser ?? '');
  const [imapUserTouched, setImapUserTouched] = useState(
    Boolean(initial && initial.imapUser !== initial.address),
  );
  const [imapPassword, setImapPassword] = useState('');
  const [imapFolder, setImapFolder] = useState(initial?.imapFolder ?? 'INBOX');
  const [maxOutboundMb, setMaxOutboundMb] = useState(String(initial?.maxOutboundMb ?? 20));
  const [trustedAuthservId, setTrustedAuthservId] = useState(initial?.trustedAuthservId ?? '');
  const [allowUnauthenticatedLocal, setAllowUnauthenticatedLocal] = useState(
    Boolean(initial?.allowUnauthenticatedLocal),
  );

  const [smtpSeparate, setSmtpSeparate] = useState(Boolean(initial?.smtpSeparate));
  const [smtpHost, setSmtpHost] = useState(initial?.smtpSeparate ? initial.smtpHost : '');
  const [smtpSecurity, setSmtpSecurity] = useState<EmailSecurityMode>(
    initial?.smtpSecurity ?? 'starttls',
  );
  const [smtpPort, setSmtpPort] = useState(String(initial?.smtpPort ?? 587));
  const [smtpPortTouched, setSmtpPortTouched] = useState(Boolean(initial));
  const [smtpAuth, setSmtpAuth] = useState(initial ? initial.smtpAuth : true);
  const [smtpUser, setSmtpUser] = useState(initial?.smtpUser ?? '');
  const [smtpPassword, setSmtpPassword] = useState('');
  const [fromName, setFromName] = useState(initial?.fromName ?? '');
  const [fromAddress, setFromAddress] = useState(
    initial?.smtpSeparate && initial.fromAddress !== initial.address ? initial.fromAddress : '',
  );
  const [replyToCustom, setReplyToCustom] = useState(
    Boolean(
      initial?.replyTo &&
      normalizeEmailAddress(initial.replyTo) !== normalizeEmailAddress(initial.address),
    ),
  );
  const [replyTo, setReplyTo] = useState(initial?.replyTo ?? '');

  const [primaryOwner, setPrimaryOwner] = useState(initialOwner);
  const [policyOpen, setPolicyOpen] = useState(false);
  const [policyDraft, setPolicyDraft] = useState<EmailSenderPolicyDraft>(() => ({
    ownerEmails: initialOwner ? [initialOwner] : [],
    senderMode: 'allowlist',
    allowlist: [],
    denylist: [],
  }));

  const [formError, setFormError] = useState('');
  const [verifying, setVerifying] = useState(false);

  const canKeepImapPassword =
    mode === 'edit' &&
    Boolean(initial) &&
    imapHost.trim().toLowerCase() === initial!.imapHost.trim().toLowerCase() &&
    imapUser.trim() === initial!.imapUser.trim();

  const hadSavedSmtpPassword = Boolean(
    initial?.smtpSeparate && initial.smtpAuth && initial.smtpUser,
  );
  const canKeepSmtpPassword =
    mode === 'edit' &&
    hadSavedSmtpPassword &&
    smtpHost.trim().toLowerCase() === initial!.smtpHost.trim().toLowerCase() &&
    smtpUser.trim() === (initial!.smtpUser ?? '').trim();

  const trimmedAddress = address.trim();
  const trimmedFrom = fromAddress.trim();
  const showReplyTo =
    smtpSeparate &&
    Boolean(trimmedFrom) &&
    trimmedFrom.toLowerCase() !== trimmedAddress.toLowerCase();

  const initialEffectiveReplyTo =
    initial?.replyTo ??
    (initial?.smtpSeparate && initial.fromAddress !== initial.address ? initial.address : '');
  const currentEffectiveReplyTo = replyToCustom
    ? replyTo.trim()
    : showReplyTo
      ? trimmedAddress
      : '';

  const isDirty =
    mode === 'setup' ||
    !initial ||
    trimmedAddress !== initial.address ||
    imapHost.trim() !== initial.imapHost ||
    imapPort.trim() !== String(initial.imapPort) ||
    imapSecurity !== initial.imapSecurity ||
    imapUser.trim() !== initial.imapUser ||
    imapPassword.length > 0 ||
    (imapFolder.trim() || 'INBOX') !== initial.imapFolder ||
    maxOutboundMb.trim() !== String(initial.maxOutboundMb) ||
    trustedAuthservId.trim() !== (initial.trustedAuthservId ?? '') ||
    allowUnauthenticatedLocal !== Boolean(initial.allowUnauthenticatedLocal) ||
    smtpSeparate !== initial.smtpSeparate ||
    smtpPort.trim() !== String(initial.smtpPort) ||
    smtpSecurity !== initial.smtpSecurity ||
    (fromName.trim() || 'Nod') !== (initial.fromName || 'Nod') ||
    (smtpSeparate &&
      (smtpHost.trim() !== (initial.smtpSeparate ? initial.smtpHost : '') ||
        smtpAuth !== initial.smtpAuth ||
        (smtpAuth && (smtpUser.trim() !== (initial.smtpUser ?? '') || smtpPassword.length > 0)) ||
        (trimmedFrom || trimmedAddress) !== initial.fromAddress ||
        currentEffectiveReplyTo !== initialEffectiveReplyTo));

  function handleAddressChange(next: string) {
    setAddress(next);
    setFormError('');
    if (!imapUserTouched) setImapUser(next.trim());
  }

  function handleImapUserChange(next: string) {
    setImapUser(next);
    setFormError('');
    setImapUserTouched(next.trim() !== '' && next.trim() !== address.trim());
  }

  function handleImapSecurityChange(next: EmailSecurityMode) {
    setImapSecurity(next);
    setFormError('');
    if (!imapPortTouched) setImapPort(String(defaultEmailPort('imap', next)));
  }

  function handleSmtpSecurityChange(next: EmailSecurityMode) {
    setSmtpSecurity(next);
    setFormError('');
    if (!smtpPortTouched) setSmtpPort(String(defaultEmailPort('smtp', next)));
  }

  function handlePolicyToggle(open: boolean) {
    if (open) {
      const normalized = normalizeEmailAddress(primaryOwner);
      if (normalized && !policyDraft.ownerEmails.includes(normalized)) {
        setPolicyDraft((current) => ({
          ...current,
          ownerEmails: [normalized, ...current.ownerEmails],
        }));
      }
    } else if (policyDraft.ownerEmails.length > 0) {
      setPrimaryOwner(policyDraft.ownerEmails[0]!);
    }
    setPolicyOpen(open);
  }

  function resolveSetupOwners(): string[] | null {
    if (policyOpen) {
      return policyDraft.ownerEmails.length > 0 ? policyDraft.ownerEmails : null;
    }
    const normalized = normalizeEmailAddress(primaryOwner);
    if (!normalized) return null;
    if (policyDraft.ownerEmails.length <= 1) return [normalized];
    return [normalized, ...policyDraft.ownerEmails.slice(1).filter((item) => item !== normalized)];
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !ready) return;
    setFormError('');

    const normalizedAddress = normalizeEmailAddress(address);
    if (!normalizedAddress) {
      setFormError('Enter a valid mailbox email address.');
      return;
    }
    if (!imapHost.trim()) {
      setFormError('Enter the IMAP host.');
      return;
    }
    const parsedImapPort = parsePortValue(imapPort);
    if (!parsedImapPort) {
      setFormError('IMAP port must be between 1 and 65535.');
      return;
    }
    if (!imapUser.trim()) {
      setFormError('Enter the IMAP username.');
      return;
    }
    if (!canKeepImapPassword && !imapPassword) {
      setFormError(
        mode === 'edit'
          ? 'Enter the password for the updated IMAP host or username.'
          : 'Enter the mailbox password.',
      );
      return;
    }

    const parsedSmtpPort = parsePortValue(smtpPort);
    if (!parsedSmtpPort) {
      setFormError('SMTP port must be between 1 and 65535.');
      return;
    }

    let normalizedFrom: string | undefined;
    let normalizedReplyTo: string | undefined;
    if (smtpSeparate) {
      if (!smtpHost.trim()) {
        setFormError('Enter the SMTP relay host.');
        return;
      }
      if (smtpAuth) {
        if (!smtpUser.trim()) {
          setFormError('Enter the SMTP username.');
          return;
        }
        if (!canKeepSmtpPassword && !smtpPassword) {
          setFormError(
            mode === 'edit' && hadSavedSmtpPassword
              ? 'Enter the password for the updated SMTP host or username.'
              : 'Enter the SMTP password.',
          );
          return;
        }
      }
      if (trimmedFrom) {
        const parsedFrom = normalizeEmailAddress(trimmedFrom);
        if (!parsedFrom) {
          setFormError('Enter a valid From email address.');
          return;
        }
        normalizedFrom = parsedFrom;
      }
      if (normalizedFrom && normalizedFrom !== normalizedAddress) {
        if (replyToCustom) {
          const parsedReply = normalizeEmailAddress(replyTo);
          if (!parsedReply) {
            setFormError('Enter a valid Reply-To email address.');
            return;
          }
          normalizedReplyTo = parsedReply;
        } else {
          normalizedReplyTo = normalizedAddress;
        }
      }
    }

    const parsedMaxMb = Number(maxOutboundMb.trim());
    if (!Number.isInteger(parsedMaxMb) || parsedMaxMb < 1 || parsedMaxMb > 100) {
      setFormError('Max outbound attachment size must be between 1 and 100 MB.');
      return;
    }

    let ownerEmails: string[];
    let senderMode = initial?.senderMode ?? policyDraft.senderMode;
    let allowlist = initial?.allowlist ?? policyDraft.allowlist;
    let denylist = initial?.denylist ?? policyDraft.denylist;
    if (mode === 'setup') {
      const resolvedOwners = resolveSetupOwners();
      if (!resolvedOwners) {
        setFormError('Add at least one valid email address for yourself.');
        return;
      }
      ownerEmails = resolvedOwners;
      senderMode = policyDraft.senderMode;
      allowlist = policyDraft.allowlist;
      denylist = policyDraft.denylist;
    } else {
      ownerEmails = initial?.ownerEmails ?? [];
    }

    const payload: EmailChannelInput = {
      address: normalizedAddress,
      imapHost: imapHost.trim(),
      imapPort: parsedImapPort,
      imapSecurity,
      imapUser: imapUser.trim(),
      ...(imapPassword
        ? { imapPassword }
        : canKeepImapPassword
          ? { keepSavedImapPassword: true }
          : {}),
      imapFolder: imapFolder.trim() || 'INBOX',
      smtpSeparate,
      smtpPort: parsedSmtpPort,
      smtpSecurity,
      ...(smtpSeparate
        ? {
            smtpHost: smtpHost.trim(),
            smtpAuth,
            ...(smtpAuth
              ? {
                  smtpUser: smtpUser.trim(),
                  ...(smtpPassword
                    ? { smtpPassword }
                    : canKeepSmtpPassword
                      ? { keepSavedSmtpPassword: true }
                      : {}),
                }
              : {}),
            ...(normalizedFrom ? { fromAddress: normalizedFrom } : {}),
            ...(normalizedReplyTo ? { replyTo: normalizedReplyTo } : {}),
          }
        : {}),
      ...(fromName.trim() ? { fromName: fromName.trim() } : {}),
      maxOutboundMb: parsedMaxMb,
      ownerEmails,
      senderMode,
      allowlist,
      denylist,
      ...(trustedAuthservId.trim() ? { trustedAuthservId: trustedAuthservId.trim() } : {}),
      ...(allowUnauthenticatedLocal ? { allowUnauthenticatedLocal: true } : {}),
    };

    setVerifying(true);
    try {
      await onSubmit(payload);
    } finally {
      setVerifying(false);
    }
  }

  const showCheckStrip = verifying || checks !== null;
  const imapState = checkRowState(verifying, checks?.imap);
  const smtpState = checkRowState(verifying, checks?.smtp);
  const effectiveSmtpHost = smtpSeparate ? smtpHost.trim() : imapHost.trim();
  const hasDetailedLegError = Boolean(checks?.imap?.detail || checks?.smtp?.detail);
  const bannerError = formError || (!hasDetailedLegError ? error : '');
  const setupPolicyRulesCount =
    policyDraft.senderMode === 'allowlist'
      ? policyDraft.allowlist.length
      : policyDraft.denylist.length;
  const setupPolicyMeta =
    setupPolicyRulesCount > 0 || policyDraft.senderMode === 'denylist'
      ? `${policyDraft.senderMode === 'denylist' ? 'Denylist' : 'Allowlist'} · ${setupPolicyRulesCount}`
      : '';

  return (
    <form
      className="email-form"
      data-analytics-private
      onSubmit={(event) => void handleSubmit(event)}
    >
      <section className="email-section">
        <div className="email-section-heading">Inbound mailbox (IMAP)</div>
        <Field label="Mailbox address">
          <Input
            type="email"
            required
            autoFocus={mode === 'setup'}
            spellCheck={false}
            placeholder="nod@example.com"
            value={address}
            disabled={busy}
            onChange={(event) => handleAddressChange(event.target.value)}
          />
        </Field>
        <div className="email-server-row">
          <Field label="IMAP host">
            <Input
              required
              spellCheck={false}
              placeholder="imap.example.com"
              value={imapHost}
              disabled={busy}
              onChange={(event) => {
                setImapHost(event.target.value);
                setFormError('');
              }}
            />
          </Field>
          <Field label="Port">
            <Input
              inputMode="numeric"
              pattern="[0-9]{1,5}"
              required
              value={imapPort}
              disabled={busy}
              onChange={(event) => {
                setImapPort(event.target.value);
                setImapPortTouched(true);
                setFormError('');
              }}
            />
          </Field>
          <Field label="Security">
            <Select
              options={emailSecurityOptions}
              value={imapSecurity}
              disabled={busy}
              onValueChange={handleImapSecurityChange}
            />
          </Field>
        </div>
        <div className="email-field-pair">
          <Field label="Username">
            <Input
              required
              spellCheck={false}
              autoComplete="username"
              placeholder="nod@example.com"
              value={imapUser}
              disabled={busy}
              onChange={(event) => handleImapUserChange(event.target.value)}
            />
          </Field>
          <Field
            label="Password"
            hint={
              mode === 'edit' && !canKeepImapPassword
                ? 'Enter the password for the updated host or username.'
                : undefined
            }
          >
            <Input
              type="password"
              autoComplete="new-password"
              required={!canKeepImapPassword}
              placeholder={
                canKeepImapPassword
                  ? 'Saved — leave blank to keep'
                  : mode === 'edit'
                    ? 'Enter password for updated login'
                    : 'Mailbox password'
              }
              value={imapPassword}
              disabled={busy}
              onChange={(event) => {
                setImapPassword(event.target.value);
                setFormError('');
              }}
            />
          </Field>
        </div>

        <Collapsible.Root>
          <Collapsible.Trigger className="email-disclosure-trigger" disabled={busy}>
            <ChevronRight size={14} aria-hidden="true" />
            <span>Advanced options</span>
            <span className="email-disclosure-meta">Folder: {imapFolder.trim() || 'INBOX'}</span>
          </Collapsible.Trigger>
          <Collapsible.Panel className="email-disclosure-panel">
            <div className="email-field-pair">
              <Field label="Mailbox folder" hint="Folder Nod watches for incoming mail.">
                <Input
                  spellCheck={false}
                  placeholder="INBOX"
                  value={imapFolder}
                  disabled={busy}
                  onChange={(event) => {
                    setImapFolder(event.target.value);
                    setFormError('');
                  }}
                />
              </Field>
              <Field
                label="Max outbound attachment size (MB)"
                hint="Limit for files attached to replies (1–100)."
              >
                <Input
                  inputMode="numeric"
                  pattern="[0-9]{1,3}"
                  value={maxOutboundMb}
                  disabled={busy}
                  onChange={(event) => {
                    setMaxOutboundMb(event.target.value);
                    setFormError('');
                  }}
                />
              </Field>
            </div>
            <Field
              label="Trusted auth server"
              hint="Optional Authentication-Results server ID to trust for sender checks."
            >
              <Input
                spellCheck={false}
                placeholder="mx.example.com"
                value={trustedAuthservId}
                disabled={busy}
                onChange={(event) => {
                  setTrustedAuthservId(event.target.value);
                  setFormError('');
                }}
              />
            </Field>
            <div className="email-switch-row">
              <div className="email-switch-copy">
                <span className="field-label">Allow unauthenticated local mail</span>
                <small>For local or LAN mail servers without SPF or DKIM headers.</small>
              </div>
              <Switch
                checked={allowUnauthenticatedLocal}
                disabled={busy}
                aria-label="Allow unauthenticated local mail"
                onCheckedChange={(checked) => {
                  setAllowUnauthenticatedLocal(checked);
                  setFormError('');
                }}
              />
            </div>
          </Collapsible.Panel>
        </Collapsible.Root>
      </section>

      <section className="email-section">
        <fieldset className="channel-modes" disabled={busy}>
          <legend>Outbound sending (SMTP)</legend>
          <label>
            <input
              type="radio"
              name="email-smtp-mode"
              checked={!smtpSeparate}
              onChange={() => {
                setSmtpSeparate(false);
                setFormError('');
              }}
            />
            <span className="email-radio-copy">
              <span>Send through the same mail server</span>
              <small>
                Uses your IMAP host and login over SMTP (
                {smtpPort.trim() || defaultEmailPort('smtp', smtpSecurity)} ·{' '}
                {emailSecurityLabel(smtpSecurity)}).
              </small>
            </span>
          </label>
          <label>
            <input
              type="radio"
              name="email-smtp-mode"
              checked={smtpSeparate}
              onChange={() => {
                setSmtpSeparate(true);
                setFormError('');
              }}
            />
            <span className="email-radio-copy">
              <span>Use a separate SMTP relay</span>
              <small>Route replies through a different server or local relay.</small>
            </span>
          </label>
        </fieldset>

        {!smtpSeparate ? (
          <Collapsible.Root>
            <Collapsible.Trigger className="email-disclosure-trigger" disabled={busy}>
              <ChevronRight size={14} aria-hidden="true" />
              <span>Customize SMTP port or From name</span>
            </Collapsible.Trigger>
            <Collapsible.Panel className="email-disclosure-panel">
              <div className="email-field-pair">
                <Field label="SMTP port">
                  <Input
                    inputMode="numeric"
                    pattern="[0-9]{1,5}"
                    required
                    value={smtpPort}
                    disabled={busy}
                    onChange={(event) => {
                      setSmtpPort(event.target.value);
                      setSmtpPortTouched(true);
                      setFormError('');
                    }}
                  />
                </Field>
                <Field label="Security">
                  <Select
                    options={emailSecurityOptions}
                    value={smtpSecurity}
                    disabled={busy}
                    onValueChange={handleSmtpSecurityChange}
                  />
                </Field>
              </div>
              <Field label="From display name">
                <Input
                  placeholder="Nod"
                  value={fromName}
                  disabled={busy}
                  onChange={(event) => {
                    setFromName(event.target.value);
                    setFormError('');
                  }}
                />
              </Field>
            </Collapsible.Panel>
          </Collapsible.Root>
        ) : (
          <div className="email-subpanel">
            <div className="email-server-row">
              <Field label="SMTP host">
                <Input
                  required
                  spellCheck={false}
                  placeholder="smtp.example.com"
                  value={smtpHost}
                  disabled={busy}
                  onChange={(event) => {
                    setSmtpHost(event.target.value);
                    setFormError('');
                  }}
                />
              </Field>
              <Field label="Port">
                <Input
                  inputMode="numeric"
                  pattern="[0-9]{1,5}"
                  required
                  value={smtpPort}
                  disabled={busy}
                  onChange={(event) => {
                    setSmtpPort(event.target.value);
                    setSmtpPortTouched(true);
                    setFormError('');
                  }}
                />
              </Field>
              <Field label="Security">
                <Select
                  options={emailSecurityOptions}
                  value={smtpSecurity}
                  disabled={busy}
                  onValueChange={handleSmtpSecurityChange}
                />
              </Field>
            </div>

            <div className="email-switch-row">
              <div className="email-switch-copy">
                <span className="field-label">Relay requires authentication</span>
                <small>Turn off for trusted LAN relays without login.</small>
              </div>
              <Switch
                checked={smtpAuth}
                disabled={busy}
                aria-label="Relay requires authentication"
                onCheckedChange={(checked) => {
                  setSmtpAuth(checked);
                  setFormError('');
                }}
              />
            </div>

            {smtpAuth && (
              <div className="email-field-pair">
                <Field label="SMTP username">
                  <Input
                    required
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="relay-user"
                    value={smtpUser}
                    disabled={busy}
                    onChange={(event) => {
                      setSmtpUser(event.target.value);
                      setFormError('');
                    }}
                  />
                </Field>
                <Field
                  label="SMTP password"
                  hint={
                    mode === 'edit' && hadSavedSmtpPassword && !canKeepSmtpPassword
                      ? 'Enter the password for the updated host or username.'
                      : undefined
                  }
                >
                  <Input
                    type="password"
                    autoComplete="new-password"
                    required={!canKeepSmtpPassword}
                    placeholder={
                      canKeepSmtpPassword
                        ? 'Saved — leave blank to keep'
                        : mode === 'edit' && hadSavedSmtpPassword
                          ? 'Enter password for updated login'
                          : 'Relay password'
                    }
                    value={smtpPassword}
                    disabled={busy}
                    onChange={(event) => {
                      setSmtpPassword(event.target.value);
                      setFormError('');
                    }}
                  />
                </Field>
              </div>
            )}

            <div className="email-field-pair">
              <Field label="From display name">
                <Input
                  placeholder="Nod"
                  value={fromName}
                  disabled={busy}
                  onChange={(event) => {
                    setFromName(event.target.value);
                    setFormError('');
                  }}
                />
              </Field>
              <Field label="From address">
                <Input
                  type="email"
                  spellCheck={false}
                  placeholder={trimmedAddress || 'nod@example.com'}
                  value={fromAddress}
                  disabled={busy}
                  onChange={(event) => {
                    setFromAddress(event.target.value);
                    setFormError('');
                  }}
                />
              </Field>
            </div>

            {showReplyTo && (
              <div className="email-reply-to-box">
                <div className="email-reply-to-head">
                  <span>Reply-To</span>
                  <span className="email-policy-badge">{replyToCustom ? 'Custom' : 'Auto'}</span>
                  <button
                    type="button"
                    className="email-reply-to-action"
                    disabled={busy}
                    onClick={() => {
                      if (replyToCustom) {
                        setReplyToCustom(false);
                        setReplyTo('');
                      } else {
                        setReplyToCustom(true);
                        if (!replyTo) setReplyTo(trimmedAddress);
                      }
                      setFormError('');
                    }}
                  >
                    {replyToCustom ? 'Use mailbox' : 'Edit'}
                  </button>
                </div>
                {replyToCustom ? (
                  <>
                    <Input
                      type="email"
                      spellCheck={false}
                      aria-label="Reply-To address"
                      placeholder={trimmedAddress || 'replies@example.com'}
                      value={replyTo}
                      disabled={busy}
                      onChange={(event) => {
                        setReplyTo(event.target.value);
                        setFormError('');
                      }}
                    />
                    <span className="email-reply-to-hint">
                      Replies return to this address instead of your inbound mailbox.
                    </span>
                  </>
                ) : (
                  <>
                    <span className="email-reply-to-value">
                      {trimmedAddress || 'Inbound mailbox'}
                    </span>
                    <span className="email-reply-to-hint">
                      Replies return to your inbound mailbox so Nod stays in the thread.
                    </span>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {mode === 'setup' && (
        <section className="email-section">
          <div className="email-section-heading">Who can email Nod</div>
          {!policyOpen && (
            <Field
              label="Your email address"
              hint={
                policyDraft.ownerEmails.length > 1
                  ? `Two-way chat with Nod. +${policyDraft.ownerEmails.length - 1} more owner ${policyDraft.ownerEmails.length - 1 === 1 ? 'address' : 'addresses'} configured below.`
                  : 'Two-way chat with Nod. You can add more addresses or sender rules below.'
              }
            >
              <Input
                type="email"
                required
                spellCheck={false}
                placeholder="you@example.com"
                value={primaryOwner}
                disabled={busy}
                onChange={(event) => {
                  setPrimaryOwner(event.target.value);
                  setFormError('');
                }}
              />
            </Field>
          )}
          <Collapsible.Root open={policyOpen} onOpenChange={handlePolicyToggle}>
            <Collapsible.Trigger className="email-disclosure-trigger" disabled={busy}>
              <ChevronRight size={14} aria-hidden="true" />
              <span>Add more senders or change sender policy</span>
              {setupPolicyMeta && <span className="email-disclosure-meta">{setupPolicyMeta}</span>}
            </Collapsible.Trigger>
            <Collapsible.Panel className="email-disclosure-panel">
              <EmailSenderPolicyEditor
                value={policyDraft}
                onChange={(next) => {
                  setPolicyDraft(next);
                  setFormError('');
                }}
                disabled={busy}
              />
            </Collapsible.Panel>
          </Collapsible.Root>
        </section>
      )}

      {showCheckStrip && (
        <div className="email-check-strip" aria-live="polite">
          <div className="email-check-row" data-state={imapState}>
            <CheckIcon state={imapState} />
            <span className="email-check-label">
              <span>Inbound (IMAP)</span>
              {imapHost.trim() && (
                <span className="email-check-host">
                  {imapHost.trim()}:{imapPort.trim() || defaultEmailPort('imap', imapSecurity)}
                </span>
              )}
            </span>
            <span className="email-check-status">{checkStatusText(imapState)}</span>
            {imapState === 'failed' && checks?.imap?.detail && (
              <div className="email-check-error">{checks.imap.detail}</div>
            )}
          </div>
          <div className="email-check-row" data-state={smtpState}>
            <CheckIcon state={smtpState} />
            <span className="email-check-label">
              <span>Outbound (SMTP)</span>
              {effectiveSmtpHost && (
                <span className="email-check-host">
                  {effectiveSmtpHost}:{smtpPort.trim() || defaultEmailPort('smtp', smtpSecurity)}
                </span>
              )}
            </span>
            <span className="email-check-status">{checkStatusText(smtpState)}</span>
            {smtpState === 'failed' && checks?.smtp?.detail && (
              <div className="email-check-error">{checks.smtp.detail}</div>
            )}
          </div>
        </div>
      )}

      {bannerError && <Notice>{bannerError}</Notice>}

      <div className="channel-wizard-actions">
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy || !ready || (mode === 'edit' && !isDirty)}>
          {busy ? 'Verifying…' : mode === 'setup' ? 'Verify & connect' : 'Verify & save'}
        </Button>
      </div>
    </form>
  );
}
