import type { Schedule, Task } from '../../shared/contracts';
import { routeModel, type ModelSelection, type WorkUsageResponse } from '../../shared/models';
import { defaultEffort } from '../../shared/model-defaults';
import type { Bot } from '../../shared/bots';
import { useModels } from '../hooks/use-models';
import { usePageData } from '../hooks/use-page-data';
import { api, errorMessage } from '../lib/api';
import { money } from '../lib/money';
import { pageDataCache } from '../lib/page-data-cache';
import { ModelPicker } from './models';
import {
  kept,
  kindNames,
  modelOf,
  scheduleTarget,
  taskTarget,
  unavailableLabel,
  workUsagePath,
} from './model-targets';

export function WorkModel({ task }: { task: Task }) {
  const models = useModels();
  const usage = usePageData<WorkUsageResponse>(workUsagePath);
  const data = models.data;
  const kind = task.work;
  if (!data || !kind) return null;
  const current = routeModel(data, kind, { task: task.model, schedule: task.scheduleModel });
  if (!current) return null;
  const chosen = modelOf(data, current.selection);
  const follows =
    current.follows === 'task'
      ? 'its own choice'
      : current.follows === 'schedule'
        ? 'same as its schedule'
        : current.follows === 'light'
          ? `same as ${kindNames[kind]}, the light model`
          : `same as ${kindNames[kind]}`;
  return (
    <div className="work-model">
      <span className="work-model-label">Model</span>
      <span className="work-model-value">
        <strong>{chosen?.name ?? 'Model unavailable'}</strong> · {follows}
      </span>
      <ModelPicker
        manageConnections={false}
        target={taskTarget(data, { ...task, work: kind }, usage.data?.tasks[task.id])}
        label="Change"
        appearance="quiet"
      />
    </div>
  );
}

export function ScheduleCost({ schedule }: { schedule: Schedule }) {
  const models = useModels();
  const usage = usePageData<WorkUsageResponse>(workUsagePath);
  const data = models.data;
  const current = data && routeModel(data, 'schedule', { schedule: schedule.model });
  const name = data && current ? modelOf(data, current.selection)?.name : undefined;
  const spent = usage.data?.schedules[schedule.id];
  const recent = spent ? spent.agentUsd + spent.otherUsd : 0;
  if (schedule.kind !== 'recurring' && recent <= 0) return null;
  return (
    <div className="work-model">
      <span className="work-model-label">Expected cost</span>
      <span className="work-model-value">
        {schedule.monthlyUsd !== null ? (
          <>
            <strong>≈{money(schedule.monthlyUsd)} a month</strong>
            {schedule.runUsd !== null && ` (≈${money(schedule.runUsd)} a run)`}
            {name && ` on ${name}`}
            {recent > 0 && ` · ${money(recent)} in the last 30 days`}
          </>
        ) : schedule.kind === 'recurring' ? (
          <>
            <strong>No estimate yet</strong>
            {recent > 0 && ` · ${money(recent)} in the last 30 days`}
          </>
        ) : (
          <>
            <strong>{money(recent)}</strong> in the last 30 days
          </>
        )}
      </span>
    </div>
  );
}

export function ScheduleModel({ schedule }: { schedule: Schedule }) {
  const models = useModels();
  const usage = usePageData<WorkUsageResponse>(workUsagePath);
  const data = models.data;
  if (!data) return null;
  const current = routeModel(data, 'schedule', { schedule: schedule.model });
  if (!data.connections.some((item) => item.status === 'connected')) return null;
  return (
    <ModelPicker
      manageConnections={false}
      target={scheduleTarget(data, schedule, usage.data?.schedules[schedule.id])}
      label={current && !modelOf(data, current.selection) ? 'Model unavailable' : undefined}
    />
  );
}

export function BotModel({ bot, onError }: { bot: Bot; onError(message: string): void }) {
  const models = useModels();
  const data = models.data;
  if (!data)
    return (
      <select className="input panel-select" disabled aria-label="Model">
        <option>…</option>
      </select>
    );
  const own = kept(data, bot.model);
  const choices = data.connections
    .filter((connection) => connection.status === 'connected')
    .flatMap((connection) =>
      connection.models.map((model) => ({
        key: `${connection.id}/${model.id}`,
        label: model.name,
        model: {
          connectionId: connection.id,
          modelId: model.id,
          effort: defaultEffort(model),
        } satisfies ModelSelection,
      })),
    );
  const value = own ? `${own.connectionId}/${own.modelId}` : '';
  return (
    <select
      className="input panel-select"
      aria-label="Model"
      value={value}
      onChange={(event) => {
        const model = choices.find((choice) => choice.key === event.target.value)?.model;
        if (!model) return;
        void api<Bot>(`/api/bots/${encodeURIComponent(bot.id)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model }),
        })
          .then(() => {
            window.dispatchEvent(new Event('nod:bots-changed'));
            void pageDataCache.refresh(workUsagePath, true);
          })
          .catch((cause) => onError(errorMessage(cause)));
      }}
    >
      {!own && (
        <option value="" disabled>
          Model unavailable
        </option>
      )}
      {own && !choices.some((choice) => choice.key === value) && (
        <option value={value}>{modelOf(data, own)?.name ?? unavailableLabel}</option>
      )}
      {choices.map((choice) => (
        <option key={choice.key} value={choice.key}>
          {choice.label}
        </option>
      ))}
    </select>
  );
}

export function NodModelName() {
  const models = useModels();
  const data = models.data;
  return <>{data ? (modelOf(data, data.selection)?.name ?? 'Model unavailable') : '…'}</>;
}
