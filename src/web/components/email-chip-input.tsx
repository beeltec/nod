import { useId, useRef, useState } from 'react';
import { normalizeSenderRule, parseSenderEntries } from '../../shared/email-policy';
import { Globe, ShieldCheck, X } from './icons';

export interface EmailChipInputProps {
  kind: 'owner' | 'allowlist' | 'denylist';
  label: string;
  showLabel?: boolean;
  entries: string[];
  owners?: string[];
  placeholder: string;
  hint?: string;
  disabled: boolean;
  onChange(next: string[]): void;
}

export function EmailChipInput({
  kind,
  label,
  showLabel = false,
  entries,
  owners = [],
  placeholder,
  hint,
  disabled,
  onChange,
}: EmailChipInputProps) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState('');
  const [feedback, setFeedback] = useState<{ message: string; error: boolean } | null>(null);

  function invalidMessage(token: string) {
    const result = normalizeSenderRule(token);
    if (kind !== 'owner' && !result.ok) return result.error;
    return 'Enter a valid email address, like you@example.com.';
  }

  function commit(raw: string) {
    const { valid, invalid } = parseSenderEntries(raw);
    const added: string[] = [];
    const kept = [...invalid];
    let error = '';
    let note = '';
    if (invalid.length === 1 && !valid.length) error = invalidMessage(invalid[0]!);
    else if (invalid.length)
      error = `Skipped ${invalid.length} invalid ${invalid.length === 1 ? 'entry' : 'entries'}: ${invalid.slice(0, 2).join(', ')}${invalid.length > 2 ? ', …' : ''}`;
    for (const { rule, kind: ruleKind } of valid) {
      if (kind === 'owner' && ruleKind === 'domain') {
        kept.push(rule);
        error = 'Owner addresses must be exact email addresses, not domains.';
      } else if (kind === 'denylist' && owners.includes(rule)) {
        kept.push(rule);
        error = 'Remove this address from Your email addresses before blocking it.';
      } else if (entries.includes(rule)) note = 'Already added.';
      else if (kind === 'allowlist' && owners.includes(rule))
        note = 'Already in your email addresses (always allowed).';
      else added.push(rule);
    }
    if (added.length) onChange([...entries, ...added]);
    setDraft(kept.join(', '));
    setFeedback(error || note ? { message: error || note, error: Boolean(error) } : null);
  }

  function remove(entry: string) {
    if (kind === 'owner' && entries.length <= 1) {
      setFeedback({ message: 'Keep at least one owner email address.', error: true });
      return;
    }
    onChange(entries.filter((item) => item !== entry));
    setFeedback(null);
    inputRef.current?.focus();
  }

  const describedBy = [hint && `${id}-hint`, feedback && `${id}-feedback`].filter(Boolean);

  return (
    <div className="email-chip-control" data-analytics-private>
      {showLabel && (
        <label htmlFor={id} className="field-label">
          {label}
        </label>
      )}
      <div
        className="email-chip-box"
        data-invalid={feedback?.error || undefined}
        data-disabled={disabled || undefined}
        onClick={(event) => {
          if (event.target === event.currentTarget) inputRef.current?.focus();
        }}
      >
        {entries.length > 0 && (
          <div className="email-chip-list" role="list" aria-label={label}>
            {entries.map((entry) => {
              const type = kind === 'owner' ? 'owner' : entry.startsWith('@') ? 'domain' : 'email';
              return (
                <span key={entry} role="listitem" className="email-chip" data-chip-type={type}>
                  {type === 'owner' && <ShieldCheck size={12} aria-hidden="true" />}
                  {type === 'domain' && <Globe size={12} aria-hidden="true" />}
                  <span>{entry}</span>
                  <button
                    type="button"
                    className="email-chip-remove"
                    disabled={disabled}
                    aria-label={`Remove ${entry}`}
                    onClick={() => remove(entry)}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                </span>
              );
            })}
          </div>
        )}
        <input
          ref={inputRef}
          id={id}
          type="text"
          inputMode="email"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          className="email-chip-field"
          value={draft}
          disabled={disabled}
          placeholder={entries.length === 0 ? placeholder : undefined}
          aria-label={showLabel ? undefined : label}
          aria-describedby={describedBy.join(' ') || undefined}
          aria-invalid={feedback?.error || undefined}
          onChange={(event) => {
            if (/[,;\n]/.test(event.target.value)) return commit(event.target.value);
            setDraft(event.target.value);
            setFeedback(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Backspace' && !draft && entries.length) remove(entries.at(-1)!);
            if (event.key !== 'Enter') return;
            event.preventDefault();
            if (draft.trim()) commit(draft);
          }}
          onPaste={(event) => {
            const pasted = event.clipboardData.getData('text/plain');
            const text = `${draft} ${pasted}`;
            if (!/[\s,;]/.test(pasted) && !parseSenderEntries(text).valid.length) return;
            event.preventDefault();
            commit(text);
          }}
          onBlur={() => {
            if (draft.trim()) commit(draft);
          }}
        />
      </div>
      {feedback && (
        <div
          id={`${id}-feedback`}
          className="email-chip-error"
          data-tone={feedback.error ? 'error' : 'hint'}
          role={feedback.error ? 'alert' : 'status'}
        >
          {feedback.message}
        </div>
      )}
      {hint && (
        <span id={`${id}-hint`} className="field-hint">
          {hint}
        </span>
      )}
    </div>
  );
}
