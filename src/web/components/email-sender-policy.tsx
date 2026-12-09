import { useId, useState } from 'react';
import { classifyEmailSender } from '../../shared/email-policy';
import { formatEmailPolicySummary, type EmailSenderPolicyDraft } from '../lib/email-channel';
import { EmailChipInput } from './email-chip-input';
import { CircleCheck, CircleSlash, ShieldCheck, Users } from './icons';
import { Input, Notice, Toggle, ToggleGroup } from './ui';

export interface EmailSenderPolicyEditorProps {
  value: EmailSenderPolicyDraft;
  onChange(next: EmailSenderPolicyDraft): void;
  disabled?: boolean;
  hideOwnerSection?: boolean;
  showTester?: boolean;
}

export function EmailSenderPolicyEditor({
  value,
  onChange,
  disabled = false,
  hideOwnerSection = false,
  showTester = true,
}: EmailSenderPolicyEditorProps) {
  const testerId = useId();
  const [testAddress, setTestAddress] = useState('');

  const summary = formatEmailPolicySummary(value);
  const verdict = testAddress.trim()
    ? classifyEmailSender(testAddress, {
        ownerEmails: value.ownerEmails,
        mode: value.senderMode,
        allowlist: value.allowlist,
        denylist: value.denylist,
      })
    : null;

  return (
    <div className="email-policy-editor" data-analytics-private>
      {!hideOwnerSection && (
        <section className="email-section">
          <div className="email-section-heading">
            <span className="email-section-title">
              <ShieldCheck size={16} aria-hidden="true" />
              Your email addresses
            </span>
            <span className="email-policy-badge" data-tone="owner">
              Two-way chat
            </span>
          </div>
          <p className="email-section-description">
            Exact email addresses only. Mail from these addresses counts as your words and receives
            email replies from Nod.
          </p>
          <EmailChipInput
            ariaLabel="Your email addresses"
            kind="owner"
            allowDomains={false}
            entries={value.ownerEmails}
            onChange={(ownerEmails) => onChange({ ...value, ownerEmails })}
            minEntries={1}
            minEntriesError="Keep at least one owner email address."
            placeholder="you@example.com"
            disabled={disabled}
          />
        </section>
      )}

      <section className="email-section">
        <div className="email-section-heading">
          <span className="email-section-title">
            <Users size={16} aria-hidden="true" />
            Other senders
          </span>
          <span className="email-policy-badge">Inbound only · untrusted</span>
        </div>
        <p className="email-section-description">
          Mail from other senders arrives as untrusted data. Nod will never auto-reply externally.
        </p>

        <ToggleGroup
          className="email-policy-modes"
          aria-label="Sender policy mode"
          value={[value.senderMode]}
          onValueChange={(next) => {
            const mode = next[0];
            if (mode === 'allowlist' || mode === 'denylist') {
              onChange({ ...value, senderMode: mode });
            }
          }}
        >
          <Toggle value="allowlist" className="email-policy-mode" disabled={disabled}>
            <span className="email-policy-mode-head">
              <span>Allowlist</span>
              <span className="email-policy-badge" data-tone="owner">
                Recommended
              </span>
            </span>
            <small>Only listed senders can reach Nod.</small>
          </Toggle>
          <Toggle value="denylist" className="email-policy-mode" disabled={disabled}>
            <span className="email-policy-mode-head">
              <span>Denylist</span>
            </span>
            <small>Anyone except blocked senders.</small>
          </Toggle>
        </ToggleGroup>

        <div className="email-policy-summary" aria-live="polite">
          {summary}
        </div>

        {value.senderMode === 'denylist' && (
          <Notice kind="info">
            In denylist mode, mail from any unblocked sender reaches Nod as untrusted data. Nod will
            not reply externally automatically, and your approval rules still apply.
          </Notice>
        )}

        <EmailChipInput
          key={value.senderMode}
          label={
            value.senderMode === 'allowlist'
              ? 'Allowed addresses and domains'
              : 'Blocked addresses and domains'
          }
          kind={value.senderMode}
          allowDomains
          entries={value.senderMode === 'allowlist' ? value.allowlist : value.denylist}
          ownerEntries={value.ownerEmails}
          onChange={(entries) =>
            onChange(
              value.senderMode === 'allowlist'
                ? { ...value, allowlist: entries }
                : { ...value, denylist: entries },
            )
          }
          placeholder="alice@acme.com or @acme.com"
          hint="Separate multiple entries with Enter, commas, or paste."
          disabled={disabled}
        />
      </section>

      {showTester && (
        <div className="email-policy-tester">
          <label htmlFor={testerId} className="email-policy-tester-label">
            Test an address
          </label>
          <Input
            id={testerId}
            type="email"
            spellCheck={false}
            placeholder="Check how Nod treats an address, e.g. billing@acme.com"
            aria-label="Test an email address against current sender rules"
            value={testAddress}
            disabled={disabled}
            onChange={(event) => setTestAddress(event.target.value)}
          />
          <div aria-live="polite">
            {verdict && verdict.kind === 'owner' && (
              <div className="email-tester-verdict" data-verdict="owner">
                <ShieldCheck size={14} aria-hidden="true" />
                <strong>Owner · two-way chat</strong>
                <span className="email-tester-rule">Matched your email: {verdict.matchedRule}</span>
              </div>
            )}
            {verdict && verdict.kind === 'external_allowed' && (
              <div className="email-tester-verdict" data-verdict="allowed">
                <CircleCheck size={14} aria-hidden="true" />
                <strong>Allowed · untrusted mail</strong>
                <span className="email-tester-rule">
                  {verdict.matchedRule
                    ? `Matched rule: ${verdict.matchedRule}`
                    : 'Allowed by denylist mode'}
                </span>
              </div>
            )}
            {verdict && verdict.kind === 'blocked' && (
              <div className="email-tester-verdict" data-verdict="blocked">
                <CircleSlash size={14} aria-hidden="true" />
                <strong>Blocked</strong>
                <span className="email-tester-rule">
                  {verdict.matchedRule
                    ? `Matched rule: ${verdict.matchedRule}`
                    : 'Not on allowlist'}
                </span>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
