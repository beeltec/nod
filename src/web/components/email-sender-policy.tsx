import { useId, useState } from 'react';
import { classifyEmailSender } from '../../shared/email-policy';
import { formatEmailPolicySummary, type EmailSenderPolicyDraft } from '../lib/email-channel';
import { EmailChipInput } from './email-chip-input';
import { CircleCheck, CircleSlash, ShieldCheck, Users } from './icons';
import { Input, Notice, Toggle, ToggleGroup } from './ui';

function testVerdict(address: string, policy: EmailSenderPolicyDraft) {
  if (!address.trim()) return null;
  const verdict = classifyEmailSender(address, { ...policy, mode: policy.senderMode });
  if (verdict.kind === 'owner')
    return {
      tone: 'owner',
      Icon: ShieldCheck,
      title: 'Owner · two-way chat',
      rule: `Matched your email: ${verdict.matchedRule}`,
    };
  if (verdict.kind === 'external_allowed')
    return {
      tone: 'allowed',
      Icon: CircleCheck,
      title: 'Allowed · untrusted mail',
      rule: verdict.matchedRule
        ? `Matched rule: ${verdict.matchedRule}`
        : 'Allowed by denylist mode',
    };
  if (verdict.kind === 'blocked')
    return {
      tone: 'blocked',
      Icon: CircleSlash,
      title: 'Blocked',
      rule: verdict.matchedRule ? `Matched rule: ${verdict.matchedRule}` : 'Not on allowlist',
    };
  return null;
}

export function EmailSenderPolicyEditor({
  value,
  onChange,
  disabled,
}: {
  value: EmailSenderPolicyDraft;
  onChange(next: EmailSenderPolicyDraft): void;
  disabled: boolean;
}) {
  const testerId = useId();
  const [testAddress, setTestAddress] = useState('');
  const verdict = testVerdict(testAddress, value);
  const list = value.senderMode;

  return (
    <div className="email-policy-editor" data-analytics-private>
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
          kind="owner"
          label="Your email addresses"
          entries={value.ownerEmails}
          placeholder="you@example.com"
          disabled={disabled}
          onChange={(ownerEmails) => onChange({ ...value, ownerEmails })}
        />
      </section>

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
          value={[list]}
          onValueChange={([mode]) => {
            if (mode === 'allowlist' || mode === 'denylist')
              onChange({ ...value, senderMode: mode });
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
          {formatEmailPolicySummary(value)}
        </div>
        {list === 'denylist' && (
          <Notice kind="info">
            In denylist mode, mail from any unblocked sender reaches Nod as untrusted data. Nod will
            not reply externally automatically, and your approval rules still apply.
          </Notice>
        )}
        <EmailChipInput
          key={list}
          kind={list}
          label={
            list === 'allowlist' ? 'Allowed addresses and domains' : 'Blocked addresses and domains'
          }
          showLabel
          entries={value[list]}
          owners={value.ownerEmails}
          placeholder="alice@acme.com or @acme.com"
          hint="Separate multiple entries with Enter, commas, or paste."
          disabled={disabled}
          onChange={(entries) => onChange({ ...value, [list]: entries })}
        />
      </section>

      <div className="email-policy-tester">
        <label htmlFor={testerId} className="email-policy-tester-label">
          Test an address
        </label>
        <Input
          id={testerId}
          inputMode="email"
          spellCheck={false}
          placeholder="Check how Nod treats an address, e.g. billing@acme.com"
          value={testAddress}
          disabled={disabled}
          onChange={(event) => setTestAddress(event.target.value)}
        />
        <div aria-live="polite">
          {verdict && (
            <div className="email-tester-verdict" data-verdict={verdict.tone}>
              <verdict.Icon size={14} aria-hidden="true" />
              <strong>{verdict.title}</strong>
              <span className="email-tester-rule">{verdict.rule}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
