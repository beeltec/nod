import { useEffect, useState, type ComponentProps } from 'react';
import type { AddedSkillPreview } from '../../shared/memory';
import { api, errorMessage } from '../lib/api';
import { ApprovalCard, ApprovalFields } from './action-card';
import { Loading, Notice } from './ui';

export const skillTitle = (name: string) =>
  `${name[0]!.toUpperCase()}${name.slice(1).replaceAll('-', ' ')}`;

export function AddedSkillReview({ preview }: { preview: AddedSkillPreview }) {
  return (
    <>
      <h4 className="memory-text">{skillTitle(preview.name)}</h4>
      <p className="memory-meta">
        {preview.description} {preview.source}.
      </p>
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
