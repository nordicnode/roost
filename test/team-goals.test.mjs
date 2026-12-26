import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeGoal, addGoal, setGoalState, validateGoals, goalProgress,
  keyResultProgress, updateKeyResult, inferGoalId, withInferredGoal,
  goalWeight, rankJobsByGoal, buildGoalsStandup, renderGoalsStandup,
  MAX_ACTIVE_GOALS } from '../src/team-goals.mjs';

const NOW = 1_800_000_000_000;
const goal = (id, extra = {}) => makeGoal({ id, title: id, state: 'active',
  keyResults: [{ title: 'ship it', current: 1, target: 4 }], ...extra }, NOW).goal;

test('1-3 active: 4th activation/add refused, KR-less activation refused', () => {
  let store = [];
  for (const id of ['goal-a', 'goal-b', 'goal-c']) {
    const r = addGoal(store, { id, title: id, state: 'active',
      keyResults: [{ title: 'k', target: 1 }] }, NOW);
    assert.equal(r.ok, true); store = r.store;
  }
  assert.equal(activeCount(store), MAX_ACTIVE_GOALS);
  assert.equal(addGoal(store, { id: 'goal-d', title: 'd', state: 'active',
    keyResults: [{ title: 'k', target: 1 }] }, NOW).ok, false);
  const draft = addGoal(store, { id: 'goal-d', title: 'd' }, NOW);
  assert.equal(draft.ok, true);
  assert.match(setGoalState(draft.store, 'goal-d', 'active', NOW).error, /already 3 active/);
  const freed = setGoalState(draft.store, 'goal-a', 'done', NOW).store;
  assert.match(setGoalState(freed, 'goal-d', 'active', NOW).error, /key results/);
  assert.equal(validateGoals(store).ok, true);
  assert.equal(validateGoals([...store, goal('goal-e')]).ok, false); // hand-built 4 active
  assert.ok(validateGoals([makeGoal({ title: 'x' }, NOW).goal]).warnings.length);
  function activeCount(s) { return s.filter(g => g.state === 'active').length; }
});

test('key results: up/down/milestone progress, update is immutable', () => {
  assert.equal(keyResultProgress({ baseline: 0, current: 1, target: 4 }), 0.25);
  assert.equal(keyResultProgress({ baseline: 100, current: 60, target: 20, direction: 'down' }), 0.5);
  assert.equal(keyResultProgress({ current: 99, target: 4 }), 1); // clamped
  assert.equal(keyResultProgress({ target: null, done: false }), 0);
  assert.equal(keyResultProgress({ target: null, done: true }), 1);
  const g = goal('goal-a');
  const r = updateKeyResult(g, g.keyResults[0].id, { current: 4 }, NOW + 1);
  assert.equal(goalProgress(r.goal), 1);
  assert.equal(g.keyResults[0].current, 1); // original untouched
  assert.equal(updateKeyResult(g, 'nope', { current: 1 }).ok, false);
  assert.equal(makeGoal({ title: 'x', keyResults: [{ title: 'k', target: 'soon' }] }).ok, false);
});

test('goal_id inference: explicit > tag > keyword > sole project; ambiguous = null', () => {
  const store = [goal('goal-relay-speed', { project: 'roost', keywords: ['latency'] }),
                 goal('goal-android', { project: 'roost', keywords: ['apk'] })];
  assert.deepEqual(inferGoalId({ goal_id: 'goal-x' }, store),
    { goal_id: 'goal-x', via: 'explicit', known: false });
  assert.equal(inferGoalId({ tags: ['goal:goal-android'] }, store).via, 'tag');
  assert.equal(inferGoalId({ title: 'cut relay latency' }, store).goal_id, 'goal-relay-speed');
  assert.equal(inferGoalId({ title: 'latency in the apk' }, store).goal_id, null); // ambiguous
  assert.equal(inferGoalId({ title: 'unrelated', project: 'roost' }, store).goal_id, null); // 2 in project
  assert.equal(inferGoalId({ title: 'unrelated', project: 'roost' }, [store[0]]).via, 'project');
  assert.equal(withInferredGoal({ title: 'apk build' }, store).goal_id, 'goal-android');
  assert.equal(withInferredGoal({ title: 'apk build', goal_id: 'goal-z' }, store).goal_id, 'goal-z');
});

test('weight: goal alignment boosts but urgent off-goal still wins', () => {
  const store = [goal('goal-a', { weight: 5, keywords: ['relay'] })];
  const onGoal = goalWeight({ priority: 3, title: 'relay fix' }, store);
  assert.equal(onGoal.score, 5); assert.equal(onGoal.goal_id, 'goal-a');
  assert.equal(goalWeight({ priority: 5, title: 'other' }, store).score, 5);
  const ranked = rankJobsByGoal([
    { id: 'j1', priority: 2, title: 'other' },
    { id: 'j2', priority: 3, title: 'relay fix' },
    { id: 'j3', priority: 4, title: 'other' }], store);
  assert.deepEqual(ranked.map(r => r.job.id), ['j2', 'j3', 'j1']);
});

test('standup section: KR %, linked counts, at-risk, unassigned drift', () => {
  const store = [goal('goal-relay', { keywords: ['relay'], weight: 5 }),
                 goal('goal-idle', { keywords: ['docs'] })];
  const jobs = [
    { id: 'j1', title: 'relay fix', state: 'in_progress' },
    { id: 'j2', title: 'relay docs', state: 'blocked', goal_id: 'goal-relay' },
    { id: 'j3', title: 'mystery', state: 'open' },
    { id: 'j4', title: 'relay old', state: 'done' }];
  const s = buildGoalsStandup({ store, jobs, now: NOW });
  const relay = s.rows.find(r => r.id === 'goal-relay');
  assert.equal(relay.progress, 0.25);
  assert.deepEqual(relay.jobs, { open: 0, inProgress: 1, blocked: 1, done: 1 });
  assert.equal(relay.atRisk, true); // blocked
  assert.equal(s.rows.find(r => r.id === 'goal-idle').atRisk, true); // nothing moving
  assert.equal(s.unassigned, 1);
  const text = renderGoalsStandup(s);
  assert.match(text, /Goals — 2 active, 1 unassigned/);
  assert.match(text, /ship it: 1\/4 \(25%\)/);
  assert.match(text, /at risk/);
});
