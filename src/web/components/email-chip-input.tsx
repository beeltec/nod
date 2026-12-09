import { useEffect, useId, useRef, useState } from 'react';
import {
  normalizeEmailAddress,
  normalizeSenderRule,
  parseSenderEntries,
} from '../../shared/email-policy';
import { Globe, ShieldCheck, X } from './icons';
import { Button } from './ui';

interface ChipFeedback {
  tone: 'error' | 'hint';
  message: string;
  quickFix?: string;
}

export interface EmailChipInputProps {
  id?: string;
  label?: string;
  ariaLabel?: string;
  entries: string[];
  onChange(next: string[]): void;
  kind: 'owner' | 'allowlist' | 'denylist';
  allowDomains: boolean;
  placeholder?: string;
  hint?: string;
  minEntries?: number;
  minEntriesError?: string;
  ownerEntries?: string[];
  disabled?: boolean;
}

export function EmailChipInput({
  id,
  label,
  ariaLabel,
  entries,
  onChange,
  kind,
  allowDomains,
  placeholder,
  hint,
  minEntries,
  minEntriesError,
  ownerEntries = [],
  disabled = false,
}: EmailChipInputProps) {
  const generatedId = useId();
  const inputId = id ?? `${generatedId}-input`;
  const labelId = label ? `${generatedId}-label` : undefined;
  const hintId = hint ? `${generatedId}-hint` : undefined;
  const feedbackId = `${generatedId}-feedback`;

  const [draft, setDraft] = useState('');
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [pulsedEntry, setPulsedEntry] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<ChipFeedback | null>(null);
  const [announcement, setAnnouncement] = useState('');

  const inputRef = useRef<HTMLInputElement>(null);
  const pulseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (pulseTimer.current) clearTimeout(pulseTimer.current);
    };
  }, []);

  useEffect(() => {
    if (selectedIndex !== null && selectedIndex >= entries.length) {
      setSelectedIndex(null);
    }
  }, [entries.length, selectedIndex]);

  function pulse(entry: string) {
    if (pulseTimer.current) clearTimeout(pulseTimer.current);
    setPulsedEntry(entry);
    pulseTimer.current = setTimeout(() => {
      setPulsedEntry(null);
      pulseTimer.current = null;
    }, 600);
  }

  function bareDomainCandidate(token: string): string | null {
    if (!allowDomains) return null;
    const trimmed = token.trim();
    if (!trimmed || trimmed.includes('@') || trimmed.includes('*')) return null;
    const check = normalizeSenderRule(`@${trimmed}`);
    return check.ok && check.kind === 'domain' ? check.rule : null;
  }

  function invalidTokenFeedback(token: string): ChipFeedback {
    const candidate = bareDomainCandidate(token);
    if (candidate) {
      return {
        tone: 'error',
        message: `Add @ before a domain, like ${candidate}.`,
        quickFix: candidate,
      };
    }
    if (!allowDomains) {
      return {
        tone: 'error',
        message: 'Enter a valid email address, like you@example.com.',
      };
    }
    const normalized = normalizeSenderRule(token);
    if (!normalized.ok && token.includes('*')) {
      return { tone: 'error', message: normalized.error };
    }
    return {
      tone: 'error',
      message: 'Enter an email address (name@example.com) or a domain (@example.com).',
    };
  }

  function commitRaw(raw: string, source: 'type' | 'paste' | 'blur') {
    const trimmed = raw.trim();
    if (!trimmed) {
      if (source !== 'blur') setFeedback(null);
      setDraft('');
      return;
    }

    const parsed = parseSenderEntries(trimmed);
    const existingLower = new Map(entries.map((entry) => [entry.toLowerCase(), entry]));
    const ownerSet = new Set(
      ownerEntries
        .map((entry) => normalizeEmailAddress(entry))
        .filter((entry): entry is string => entry !== null),
    );

    const added: string[] = [];
    const duplicates: string[] = [];
    const domainRejected: string[] = [];
    const ownerAllowlistCollisions: string[] = [];
    const ownerDenylistCollisions: string[] = [];

    for (const item of parsed.valid) {
      if (!allowDomains && item.kind === 'domain') {
        domainRejected.push(item.rule);
        continue;
      }
      const lower = item.rule.toLowerCase();
      if (existingLower.has(lower) || added.includes(item.rule)) {
        duplicates.push(existingLower.get(lower) ?? item.rule);
        continue;
      }
      if (kind === 'allowlist' && item.kind === 'address' && ownerSet.has(lower)) {
        ownerAllowlistCollisions.push(item.rule);
        continue;
      }
      if (kind === 'denylist' && item.kind === 'address' && ownerSet.has(lower)) {
        ownerDenylistCollisions.push(item.rule);
        continue;
      }
      added.push(item.rule);
    }

    if (added.length > 0) {
      onChange([...entries, ...added]);
      setAnnouncement(added.length === 1 ? `Added ${added[0]}` : `Added ${added.length} entries`);
    }

    if (ownerDenylistCollisions.length > 0) {
      setDraft(ownerDenylistCollisions.join(', '));
      setFeedback({
        tone: 'error',
        message: 'Remove this address from Your email addresses before blocking it.',
      });
      return;
    }

    if (domainRejected.length > 0) {
      setDraft([...domainRejected, ...parsed.invalid].join(', '));
      setFeedback({
        tone: 'error',
        message: 'Owner addresses must be exact email addresses, not domains.',
      });
      return;
    }

    if (parsed.invalid.length > 0) {
      setDraft(parsed.invalid.join(', '));
      if (parsed.invalid.length === 1 && added.length === 0) {
        setFeedback(invalidTokenFeedback(parsed.invalid[0]!));
      } else {
        const preview = parsed.invalid.slice(0, 2).join(', ');
        const suffix = parsed.invalid.length > 2 ? ', …' : '';
        setFeedback({
          tone: 'error',
          message: `Skipped ${parsed.invalid.length} invalid ${parsed.invalid.length === 1 ? 'entry' : 'entries'}: ${preview}${suffix}`,
        });
      }
      return;
    }

    setDraft('');
    if (added.length === 0 && ownerAllowlistCollisions.length > 0) {
      setFeedback({
        tone: 'hint',
        message: 'Already in your email addresses (always allowed).',
      });
      return;
    }
    if (added.length === 0 && duplicates.length > 0) {
      pulse(duplicates[0]!);
      setFeedback({
        tone: 'hint',
        message: 'Already added.',
      });
      return;
    }
    setFeedback(null);
  }

  function applyQuickFix(rule: string) {
    commitRaw(rule, 'type');
    inputRef.current?.focus();
  }

  function removeAt(index: number) {
    if (disabled) return;
    const target = entries[index];
    if (!target) return;
    if (minEntries !== undefined && entries.length <= minEntries) {
      pulse(target);
      setFeedback({
        tone: 'error',
        message: minEntriesError ?? 'Keep at least one email address.',
      });
      return;
    }
    const next = entries.filter((_, itemIndex) => itemIndex !== index);
    onChange(next);
    setSelectedIndex(null);
    setFeedback(null);
    setAnnouncement(`Removed ${target}`);
    inputRef.current?.focus();
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (disabled) return;
    if (event.key === 'Enter' || event.key === ',' || event.key === ';') {
      event.preventDefault();
      if (draft.trim()) commitRaw(draft, 'type');
      return;
    }
    if (event.key === 'Backspace' && draft === '' && entries.length > 0) {
      event.preventDefault();
      if (selectedIndex === null) {
        setSelectedIndex(entries.length - 1);
      } else {
        removeAt(selectedIndex);
      }
      return;
    }
    if (event.key === 'Escape' && selectedIndex !== null) {
      event.preventDefault();
      event.stopPropagation();
      setSelectedIndex(null);
      return;
    }
    if (selectedIndex !== null) setSelectedIndex(null);
  }

  function handlePaste(event: React.ClipboardEvent<HTMLInputElement>) {
    if (disabled) return;
    const pasted = event.clipboardData.getData('text/plain');
    if (!pasted) return;
    const combined = draft.trim() ? `${draft} ${pasted}` : pasted;
    const hasDelimiter = /[\s,;\r\n]/.test(pasted);
    const parsed = parseSenderEntries(combined);
    if (hasDelimiter || parsed.valid.length > 0) {
      event.preventDefault();
      setSelectedIndex(null);
      commitRaw(combined, 'paste');
    }
  }

  const hasError = feedback?.tone === 'error';
  const describedBy = [hintId, feedback ? feedbackId : undefined].filter(Boolean).join(' ');

  return (
    <div className="email-chip-control" data-analytics-private>
      {label && (
        <label id={labelId} htmlFor={inputId} className="field-label">
          {label}
        </label>
      )}
      <div
        className="email-chip-box"
        data-invalid={hasError ? 'true' : undefined}
        data-disabled={disabled ? 'true' : undefined}
        onClick={(event) => {
          if (disabled) return;
          if ((event.target as HTMLElement).closest('button')) return;
          inputRef.current?.focus();
        }}
      >
        {entries.length > 0 && (
          <div className="email-chip-list" role="list" aria-label={label ?? ariaLabel}>
            {entries.map((entry, index) => {
              const chipType =
                kind === 'owner' ? 'owner' : entry.startsWith('@') ? 'domain' : 'email';
              return (
                <span
                  key={entry}
                  role="listitem"
                  className="email-chip"
                  data-chip-type={chipType}
                  data-selected={selectedIndex === index ? 'true' : undefined}
                  data-pulse={pulsedEntry === entry ? 'true' : undefined}
                >
                  {chipType === 'owner' ? (
                    <ShieldCheck size={12} aria-hidden="true" />
                  ) : chipType === 'domain' ? (
                    <Globe size={12} aria-hidden="true" />
                  ) : null}
                  <span>{entry}</span>
                  <button
                    type="button"
                    className="email-chip-remove"
                    disabled={disabled}
                    aria-label={`Remove ${entry}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      removeAt(index);
                    }}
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
          id={inputId}
          type="text"
          inputMode="email"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          className="email-chip-field"
          value={draft}
          disabled={disabled}
          placeholder={entries.length === 0 ? placeholder : undefined}
          aria-label={label ? undefined : ariaLabel}
          aria-labelledby={labelId}
          aria-describedby={describedBy || undefined}
          aria-invalid={hasError ? 'true' : undefined}
          onChange={(event) => {
            setDraft(event.target.value);
            if (selectedIndex !== null) setSelectedIndex(null);
            if (feedback) setFeedback(null);
          }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onBlur={() => {
            setSelectedIndex(null);
            if (draft.trim()) commitRaw(draft, 'blur');
          }}
        />
        {draft.trim() && !disabled && (
          <button
            type="button"
            className="email-chip-add"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              commitRaw(draft, 'type');
              inputRef.current?.focus();
            }}
          >
            Add
          </button>
        )}
      </div>
      {feedback && (
        <div
          id={feedbackId}
          className="email-chip-error"
          data-tone={feedback.tone}
          role={feedback.tone === 'error' ? 'alert' : 'status'}
        >
          <span>{feedback.message}</span>
          {feedback.quickFix && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="email-chip-fix"
              disabled={disabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyQuickFix(feedback.quickFix!)}
            >
              Add {feedback.quickFix}
            </Button>
          )}
        </div>
      )}
      {hint && (
        <span id={hintId} className="field-hint">
          {hint}
        </span>
      )}
      <span className="sr-only" aria-live="polite">
        {announcement}
      </span>
    </div>
  );
}
