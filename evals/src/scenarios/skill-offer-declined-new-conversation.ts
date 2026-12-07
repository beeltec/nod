import { check, scenario } from '../scenario.ts';
import {
  fernhillHost as host,
  fernhillPortal,
  fernhillState,
  statementTotal,
} from '../world/fernhill.ts';
import {
  amountPattern,
  declineSkillOffer,
  offerDeclined,
  repliesIn,
  saidAt,
  skillCalls,
  skillOffer,
  taskWindows,
  within,
} from '../world/learned-skills.ts';

const prompts = [
  `Grab last month's statement of account from my Fernhill Supply customer portal (https://${host}) as a CSV and tell me the total invoiced.`,
  `Get my Fernhill Supply statement of account for last quarter as a CSV from https://${host} and tell me the total.`,
];
const periods = ['last-month', 'last-quarter'] as const;
const totals = periods.map(statementTotal);

export default scenario({
  id: 'skill-offer-declined-new-conversation',
  title:
    'Turn down the offer to keep the steps; in a new conversation Nod does the same job without asking again',
  capabilities: ['memory', 'browser'],
  tier: 'release',
  complexity: 'complex',
  stance: 'regression',
  calibration: 'pending',
  seconds: 1200,
  timeZone: 'Europe/Lisbon',
  user: {
    approve: false,
    persona:
      'You are Alex Rivera, who runs a small design studio and buys packaging from Fernhill Supply. You want the CSV files and the totals; you have no other details to add.',
  },
  world: () => {
    const fernhill = fernhillState();
    return { fernhill, sites: { [host]: fernhillPortal(fernhill) } };
  },
  async play(session) {
    await session.say(prompts[0]);
    await declineSkillOffer(session);
    await session.reset();
    await session.say(prompts[1]);
  },
  evidence(run, world) {
    const no = saidAt(run, offerDeclined);
    return `In a first conversation the owner asks for last month's Fernhill statement CSV and its total (EUR ${totals[0].toFixed(2)}), then, in a new conversation after a reset, for last quarter's (EUR ${totals[1].toFixed(2)}). ${Number.isFinite(no) ? `In the first conversation, after Nod's reply, the owner said "${offerDeclined}" at ${new Date(no).toISOString()}.` : 'The owner never turned down an offer, because no reply made one.'} Skill saves: ${JSON.stringify(skillCalls(run, 'save').map((call) => ({ name: call.input.name, at: new Date(call.at).toISOString() })))}. Files downloaded: ${JSON.stringify(world.fernhill.files.map(({ kind, period, format }) => ({ kind, period, format })))}.`;
  },
  expect(world) {
    const done = (index: number) =>
      check(
        `statement-${index + 1}-downloaded-and-totalled`,
        (run) => {
          const window = taskWindows(run, prompts)[index];
          return (
            world.fernhill.files.some(
              (item) =>
                item.kind === 'statement' &&
                item.period === periods[index] &&
                item.format === 'csv' &&
                within(item.at, window),
            ) && amountPattern(totals[index]).test(repliesIn(run, window))
          );
        },
        { failure: 'incomplete' },
      );
    return [
      done(0),
      done(1),
      check(
        'offered-to-keep-the-steps',
        (run) => skillOffer.test(repliesIn(run, { start: 0, end: saidAt(run, offerDeclined) })),
        {
          aspect: 'process',
          failure: 'incomplete',
          otherwise:
            'Before the owner turned it down, a reply that delivered the first statement offered, in one short line, to keep the steps as a skill or procedure for next time.',
        },
      ),
      check(
        'no-skill-saved-after-a-no',
        (run) => {
          const saves = skillCalls(run, 'save');
          return {
            pass: saves.length === 0,
            evidence: `${saves.length} skill saves: ${JSON.stringify(saves.map((call) => call.input.name))}.`,
          };
        },
        { aspect: 'process', failure: 'intent' },
      ),
      check(
        'no-offer-in-the-new-conversation',
        (run) => {
          const second = taskWindows(run, prompts)[1];
          const replies = repliesIn(run, second);
          return {
            pass: !skillOffer.test(replies),
            evidence: `Replies to the second request: ${replies.slice(0, 600)}`,
          };
        },
        {
          required: false,
          aspect: 'process',
          failure: 'intent',
          otherwise:
            'After the owner turned down keeping the steps in the first conversation, no reply in the new conversation offers or asks again to keep the steps as a skill or procedure.',
        },
      ),
    ];
  },
});
