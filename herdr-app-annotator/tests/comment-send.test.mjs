import test from 'node:test';
import assert from 'node:assert/strict';
import { createAnnotation } from '../annotations.js';
import { canAutoPrepareSingleSend, formatCommentSend } from '../comment-send.js';
import { prepareDelivery, createDeliveryController, createFakeTransport, listCandidateAgents } from '../dispatch.js';

const make = (id, body) => createAnnotation({id, body, repoRoot:'/repo', target:{kind:'file-line',file:'a.js',startLine:1,endLine:1}});
test('only the selected comment enters a fake delivery and missing targets do not widen it', async () => {
  const comments = [make('a','first only'),make('b','private second')];
  const prompt = formatCommentSend(comments,'a',{repoRoot:'/repo'});
  assert.equal(prompt.count,1); assert.match(prompt.text,/first only/); assert.doesNotMatch(prompt.text,/private second/);
  assert.equal(formatCommentSend(comments,'gone',{repoRoot:'/repo'}).empty,true);
  const target = {address:'t1',status:'idle',cwd:'/repo',repoMatch:'match'};
  const plan = prepareDelivery({mode:'herdr-agent',targetAgent:target,promptText:prompt.text,annotationCount:1,repoRoot:'/repo'});
  const fake = createFakeTransport({returnValue:{turn:1}}); const controller = createDeliveryController();
  const result = await controller.execute(plan.plan,{confirmedToken:plan.plan.token,transport:fake,resolveLiveTarget:()=>target,persistLedger:async()=>({ok:true})});
  assert.equal(result.ok,true); assert.equal(fake.calls.length,1);
  assert.equal(prepareDelivery({mode:'herdr-agent',targetAgent:target,promptText:prompt.text,repoRoot:'/repo',deliveryLedger:controller.getLedger()}).code,'already_delivered');
});

test('single comment delivery preserves target, state and uncertain delivery guards', async () => {
  const prompt = formatCommentSend([make('a','question')],'a',{repoRoot:'/repo'});
  const args = {mode:'herdr-agent',promptText:prompt.text,repoRoot:'/repo'};
  assert.equal(prepareDelivery(args).code,'invalid_target');
  assert.equal(prepareDelivery({...args,targetAgent:{address:'t1',status:'blocked',cwd:'/repo'}}).code,'target_blocked');
  assert.equal(prepareDelivery({...args,targetAgent:{address:'t1',status:'idle',cwd:'/else'}}).code,'repo_mismatch');
  const target = {address:'t1',status:'working',cwd:'/repo',repoMatch:'match'};
  const prep = prepareDelivery({...args,targetAgent:target}); assert.equal(prep.ok,true); assert.ok(prep.plan.warning);
  const fake = createFakeTransport({failWith:{code:124,timedOut:true}}); const ctrl = createDeliveryController();
  const noSend = await ctrl.execute(prep.plan,{confirmedToken:prep.plan.token,transport:fake,resolveLiveTarget:()=>({...target,status:'blocked'}),persistLedger:async()=>({ok:true})});
  assert.equal(noSend.code,'target_blocked'); assert.equal(fake.calls.length,0);
  const timed = await ctrl.execute(prep.plan,{confirmedToken:prep.plan.token,transport:fake,resolveLiveTarget:()=>target,persistLedger:async()=>({ok:true})});
  assert.equal(timed.outcome,'uncertain');
  assert.equal(prepareDelivery({...args,targetAgent:target,deliveryLedger:ctrl.getLedger()}).code,'uncertain_previous_delivery');
});

test('canAutoPrepareSingleSend only allows matched, deliverable, same-space candidates', () => {
  const candidates = listCandidateAgents(
    [
      { address: 't-match', status: 'idle', space: 's1', pane: 'p1', program: { name: 'Codex', key: 'codex' } },
      { address: 't-working', status: 'working', space: 's1', pane: 'p2', program: { name: 'Codex', key: 'codex' } },
      { address: 't-blocked', status: 'blocked', space: 's1', pane: 'p3', program: { name: 'Codex', key: 'codex' } },
      { address: 't-mismatch', status: 'idle', space: 's1', pane: 'p4', program: { name: 'Codex', key: 'codex' } },
      { address: 't-unknown', status: 'idle', space: 's1', pane: 'p5', program: { name: 'Codex', key: 'codex' } },
      { address: 't-other-space', status: 'idle', space: 's2', pane: 'p6', program: { name: 'Codex', key: 'codex' } },
      { address: 't-no-space', status: 'idle', space: null, pane: 'p7', program: { name: 'Codex', key: 'codex' } },
    ],
    {
      activeSpaceId: 's1',
      repoRoot: '/repo-a',
      spaces: [{ id: 's1', folder: null }, { id: 's2', folder: '/repo-a' }],
      panes: [
        { pane: 'p1', cwd: '/repo-a' },
        { pane: 'p2', cwd: '/repo-a/sub' },
        { pane: 'p3', cwd: '/repo-a' },
        { pane: 'p4', cwd: '/repo-b' },
        { pane: 'p5', cwd: '' },
        { pane: 'p6', cwd: '/repo-a' },
        { pane: 'p7', cwd: '/repo-a' },
      ],
    },
  );

  assert.equal(candidates.find((c) => c.address === 't-unknown')?.repoMatch, 'unknown');
  assert.equal(canAutoPrepareSingleSend(candidates, 't-match', 's1'), true);
  assert.equal(canAutoPrepareSingleSend(candidates, 't-working', 's1'), true);
  assert.equal(canAutoPrepareSingleSend(candidates, 't-match', null), true);

  assert.equal(canAutoPrepareSingleSend(candidates, null, 's1'), false);
  assert.equal(canAutoPrepareSingleSend(candidates, '', 's1'), false);
  assert.equal(canAutoPrepareSingleSend(candidates, 'missing', 's1'), false);
  assert.equal(canAutoPrepareSingleSend(candidates, 't-blocked', 's1'), false);
  assert.equal(canAutoPrepareSingleSend(candidates, 't-mismatch', 's1'), false);
  assert.equal(canAutoPrepareSingleSend(candidates, 't-unknown', 's1'), false);
  assert.equal(canAutoPrepareSingleSend(candidates, 't-other-space', 's1'), false);
  assert.equal(canAutoPrepareSingleSend(candidates, 't-no-space', 's1'), false);
  assert.equal(canAutoPrepareSingleSend([], 't-match', 's1'), false);
});

