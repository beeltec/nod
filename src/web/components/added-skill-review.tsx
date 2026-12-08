import { useEffect, useState, type ComponentProps } from 'react';
import type { AddedSkillPreview } from '../../shared/memory';
import { api, errorMessage } from '../lib/api';
import { ApprovalCard, ApprovalFields } from './action-card';
import { Loading, Notice } from './ui';

export const skillTitle = (name: string) =>
  `${name[0]!.toUpperCase()}${name.slice(1).replaceAll('-', ' ')}`;

function changedLines(before: string, after: string) {
  const a = before.split('\n');
  const b = after.split('\n');
  const common = a.map(() => new Array<number>(b.length + 1).fill(0));
  common.push(new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      common[i]![j] =
        a[i] === b[j]
          ? common[i + 1]![j + 1]! + 1
          : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
  const lines: Array<{ kind: 'removed' | 'added'; text: string }> = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++;
      j++;
    } else if (j < b.length && (i === a.length || common[i]![j + 1]! > common[i + 1]![j]!))
      lines.push({ kind: 'added', text: b[j++]! });
    else lines.push({ kind: 'removed', text: a[i++]! });
  }
  return lines;
}

export function AddedSkillReview({ preview }: { preview: AddedSkillPreview }) {
  const replaces = preview.replaces;
  return (
    <>
      <h4 className="memory-text">{skillTitle(preview.name)}</h4>
      <p className="memory-meta">
        {preview.description} {preview.source}.
      </p>
      {replaces && (
        <div className="memory-skill-changes">
          <p className="memory-meta">
            {replaces.source === preview.source
              ? 'This replaces the skill you added. What changed:'
              : `This replaces the skill you added from ${replaces.source}. What changed:`}
          </p>
          {replaces.description !== preview.description && (
            <p className="memory-meta">When to use it was: {replaces.description}</p>
          )}
          <pre className="memory-skill-body">
            {changedLines(replaces.body, preview.body).map((line, index) => (
              <span key={index} className={`memory-skill-${line.kind}`}>
                {line.kind === 'added' ? '+ ' : '− '}
                {line.text}
                {'\n'}
              </span>
            ))}
          </pre>
        </div>
      )}
      {preview.warnings.map((warning) => (
        <Notice key={warning}>{warning}</Notice>
      ))}
      {preview.leftOut.length > 0 && (
        <p className="memory-meta">Left out: {preview.leftOut.join('; ')}.</p>
      )}
      {preview.notes.map((note) => (
        <p key={note} className="memory-meta">
          {note}
        </p>
      ))}
      <pre className="memory-skill-body">{preview.body}</pre>
      <p className="memory-meta">
        Nod reads this skill before a matching task. It can’t act on it without your OK.
      </p>
    </>
  );
}

export function SkillApprovalCard({
  approval,
  disabled = false,
  onAnswer,
}: Omit<ComponentProps<typeof ApprovalCard>, 'children'>) {
  const draftId = approval.state === 'pending' ? approval.skillDraft : undefined;
  const [preview, setPreview] = useState<AddedSkillPreview | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!draftId) return;
    const controller = new AbortController();
    api<AddedSkillPreview>(`/api/memory/added-skills/drafts/${draftId}`, {
      signal: controller.signal,
    })
      .then(setPreview)
      .catch((cause) => {
        if (!controller.signal.aborted) setError(errorMessage(cause));
      });
    return () => controller.abort();
  }, [draftId]);
  return (
    <ApprovalCard
      approval={approval}
      disabled={disabled || Boolean(draftId && !preview)}
      onAnswer={onAnswer}
    >
      {approval.fields && <ApprovalFields fields={approval.fields} />}
      {draftId &&
        (error ? (
          <Notice>{error}</Notice>
        ) : preview ? (
          <div className="memory-form" data-analytics-private>
            <AddedSkillReview preview={preview} />
          </div>
        ) : (
          <Loading />
        ))}
    </ApprovalCard>
  );
}
