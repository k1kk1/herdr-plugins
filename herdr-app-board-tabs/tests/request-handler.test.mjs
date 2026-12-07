import test from 'node:test';
import assert from 'node:assert/strict';
import {
  annotatorProps as handlerAnnotatorProps,
  handleAnnotatorRequest,
  inboxPath,
  parseAnnotatorReqCommand,
  queuePath as handlerQueuePath,
  validateRequest as handlerValidateRequest,
} from '../request-handler.js';
import {
  annotatorProps as protocolAnnotatorProps,
  validateRequest as protocolValidateRequest,
} from '../../annotator-request/bridge/protocol.js';
import { queuePath as bridgeQueuePath } from '../../annotator-request/bridge/queue.js';
import { queuePath as annotatorQueuePath } from '../../herdr-app-annotator/review-queue.js';

const ID = 'a'.repeat(48);

function makeMemoryFs(initial = {}) {
  const files = new Map(Object.entries(initial));
  const writes = [];
  return {
    files,
    writes,
    readTextFile: async (filePath) => (files.has(filePath) ? files.get(filePath) : null),
    writeTextFile: async (filePath, text, expected) => {
      const current = files.has(filePath) ? files.get(filePath) : null;
      assert.equal(current, expected, `CAS mismatch for ${filePath}`);
      files.set(filePath, text);
      writes.push({ filePath, text, expected });
    },
  };
}

test('parseAnnotatorReqCommand and cross-mod contract parity', () => {
  assert.equal(parseAnnotatorReqCommand(`annotator-req:${ID}`), ID);
  assert.equal(parseAnnotatorReqCommand(`  annotator-req:${ID}  `), ID);
  assert.equal(parseAnnotatorReqCommand('annotator-req:abc'), null);
  assert.equal(parseAnnotatorReqCommand('other:cmd'), null);
  assert.equal(parseAnnotatorReqCommand(null), null);

  for (const root of ['/repo', '/Users/kikki/work/my repo (v2)/', '/tmp/a_b-c']) {
    const cleanRoot = root.replace(/\/+$/, '');
    assert.equal(handlerQueuePath('/home/app/', cleanRoot), bridgeQueuePath('/home/app', cleanRoot));
    assert.equal(handlerQueuePath('/home/app', cleanRoot), annotatorQueuePath('/home/app', cleanRoot));
  }

  const req = {
    id: ID,
    repoRoot: '/repo',
    surface: 'markdown',
    file: '/repo/plan.md',
    presentation: 'panel',
    ackPath: '/tmp/s1/ack.json',
    bridgeAckPath: '/tmp/s1/bridge-ack.json',
    resultPath: '/tmp/s1/result.json',
  };
  assert.deepEqual(handlerValidateRequest(req), protocolValidateRequest(req));
  assert.deepEqual(handlerAnnotatorProps(req), protocolAnnotatorProps(req));
  assert.deepEqual(
    handlerAnnotatorProps(req, { handoffSpaceId: 's1' }),
    protocolAnnotatorProps(req, { handoffSpaceId: 's1' })
  );
  assert.equal(handlerAnnotatorProps(req, { handoffSpaceId: 's1' }).handoffSpaceId, 's1');
  assert.throws(() => handlerValidateRequest({ ...req, bridgeAckPath: 'relative/bridge-ack.json' }));
  assert.throws(() => handlerValidateRequest({ ...req, bridgeAckPath: '/tmp/s1/ack.json' }));
  assert.throws(() => protocolValidateRequest({ ...req, bridgeAckPath: '/tmp/s1/ack.json' }));
});

test('handleAnnotatorRequest claims ackPath before launching popup overlay and passes handoffSpaceId', async () => {
  const home = '/tmp/herdr-home';
  const req = {
    id: ID,
    repoRoot: '/repo',
    surface: 'diff',
    file: null,
    presentation: 'popup',
    ackPath: '/tmp/s-pop/ack.json',
    resultPath: '/tmp/s-pop/result.json',
  };
  const fs = makeMemoryFs({ [inboxPath(home, ID)]: JSON.stringify(req) });
  const overlays = [];
  const runs = [];
  const sharedWrites = [];
  let ackClaimedBeforeOpen = false;

  const res = await handleAnnotatorRequest(ID, {
    appHome: () => home,
    readTextFile: fs.readTextFile,
    writeTextFile: fs.writeTextFile,
    exec: async () => { throw Error('exec should not run'); },
    focused: () => ({ space: 's1' }),
    spaces: () => [{ id: 's1', active: true, machine: null }],
    openOverlay: (spec) => {
      ackClaimedBeforeOpen = fs.files.has(req.ackPath);
      overlays.push(spec);
      return 'ov-1';
    },
    setShared: (k, v) => sharedWrites.push([k, v]),
    run: (cmd, args) => runs.push([cmd, args]),
  });

  assert.equal(res.ok, true);
  assert.equal(res.mode, 'popup');
  assert.equal(ackClaimedBeforeOpen, true);
  assert.equal(overlays.length, 1);
  assert.equal(overlays[0].mod, 'herdr-annotator');
  assert.equal(overlays[0].props.handoffResultPath, req.resultPath);
  assert.equal(overlays[0].props.handoffSpaceId, 's1');
  assert.equal(runs.length, 0);
  assert.equal(sharedWrites.length, 0);
  const ack = JSON.parse(fs.files.get(req.ackPath));
  assert.deepEqual(ack, { version: 1, requestId: ID, outcome: 'accepted' });
});

test('handleAnnotatorRequest routes panel presentation through shared pending-request with handoffSpaceId after ackPath CAS', async () => {
  const home = '/tmp/herdr-home';
  const req = {
    id: ID,
    repoRoot: '/repo',
    surface: 'markdown',
    file: '/repo/doc.md',
    presentation: 'panel',
    ackPath: '/tmp/s-panel/ack.json',
    resultPath: '/tmp/s-panel/result.json',
  };
  const fs = makeMemoryFs({ [inboxPath(home, ID)]: JSON.stringify(req) });
  const events = [];

  const res = await handleAnnotatorRequest(ID, {
    appHome: () => home,
    readTextFile: fs.readTextFile,
    writeTextFile: fs.writeTextFile,
    exec: async () => { throw Error('exec should not run'); },
    focused: () => ({ space: 's1' }),
    spaces: () => [{ id: 's1', active: true, machine: null }],
    openOverlay: () => { throw Error('overlay should not open'); },
    setShared: (k, v) => events.push(['setShared', k, v]),
    run: (cmd, args) => events.push(['run', cmd, args]),
  });

  assert.equal(res.ok, true);
  assert.equal(res.mode, 'panel');
  assert.deepEqual(events, [
    [
      'setShared',
      'herdr-annotator.pending-request',
      {
        id: ID,
        targetPresentation: 'panel',
        handoffSpaceId: 's1',
        props: handlerAnnotatorProps(req, { handoffSpaceId: 's1' }),
      },
    ],
    ['run', 'layout.select', { stack: 'panel-body', child: 'annotator-panel' }],
    ['run', 'layout.show', { id: 'panel' }],
    ['run', 'herdr-annotator.apply-request', undefined],
  ]);
  const ack = JSON.parse(fs.files.get(req.ackPath));
  assert.deepEqual(ack, { version: 1, requestId: ID, outcome: 'accepted' });
});

test('handleAnnotatorRequest enqueues without opening UI, deduplicates unchanged diff, and rejects Space change', async () => {
  const home = '/tmp/herdr-home';
  const req = {
    id: ID,
    repoRoot: '/repo',
    action: 'enqueue',
    queueFile: 'src/app.js',
    surface: 'diff',
    file: null,
    presentation: 'popup',
    ackPath: '/tmp/s-enq/ack.json',
    resultPath: '/tmp/s-enq/result.json',
  };
  const fs = makeMemoryFs({ [inboxPath(home, ID)]: JSON.stringify(req) });
  let activeSpace = { id: 's1', active: true, machine: null };
  let execCalls = 0;

  const makeDeps = () => ({
    appHome: () => home,
    readTextFile: fs.readTextFile,
    writeTextFile: fs.writeTextFile,
    exec: async (_cmd, argv, opts) => {
      assert.equal(Object.hasOwn(opts, 'on'), false);
      execCalls++;
      return {
        code: 0,
        stdout: argv.includes('rev-parse')
          ? '/repo\n'
          : 'diff --git a/src/app.js b/src/app.js\n@@ -1 +1 @@\n-old\n+new\n',
      };
    },
    focused: () => ({ space: 's1' }),
    spaces: () => [activeSpace],
    openOverlay: () => { throw Error('no UI allowed for enqueue'); },
    setShared: () => { throw Error('no UI allowed for enqueue'); },
    run: () => { throw Error('no UI allowed for enqueue'); },
  });

  const r1 = await handleAnnotatorRequest(ID, makeDeps());
  assert.equal(r1.ok, true);
  assert.equal(r1.changed, true);
  assert.deepEqual(JSON.parse(fs.files.get(req.ackPath)), { version: 1, requestId: ID, outcome: 'accepted' });
  assert.deepEqual(JSON.parse(fs.files.get(req.resultPath)), {
    version: 1,
    requestId: ID,
    outcome: 'queued',
    changed: true,
    file: 'src/app.js',
  });
  assert.equal(JSON.parse(fs.files.get(annotatorQueuePath(home, '/repo'))).items.length, 1);

  // Repeat enqueue with same diff -> changed: false
  fs.files.delete(req.ackPath);
  fs.files.delete(req.resultPath);
  const r2 = await handleAnnotatorRequest(ID, makeDeps());
  assert.equal(r2.ok, true);
  assert.equal(r2.changed, false);
  assert.equal(JSON.parse(fs.files.get(req.resultPath)).changed, false);
  assert.equal(execCalls, 4);

  // Space changes during exec -> rejected
  fs.files.delete(req.ackPath);
  fs.files.delete(req.resultPath);
  const deps3 = makeDeps();
  deps3.exec = async () => {
    activeSpace = { id: 's2', active: true, machine: null };
    return { code: 0, stdout: '/repo\n' };
  };
  const r3 = await handleAnnotatorRequest(ID, deps3);
  assert.equal(r3.ok, false);
  assert.equal(r3.outcome, 'rejected');
  assert.equal(JSON.parse(fs.files.get(req.resultPath)).outcome, 'rejected');
});

test('handleAnnotatorRequest rejects remote Space and ignores invalid/missing inbox requests', async () => {
  const home = '/tmp/herdr-home';
  const req = {
    id: ID,
    repoRoot: '/repo',
    surface: 'diff',
    file: null,
    presentation: 'popup',
    ackPath: '/tmp/s-rem/ack.json',
    resultPath: '/tmp/s-rem/result.json',
  };
  const fs = makeMemoryFs({ [inboxPath(home, ID)]: JSON.stringify(req) });

  const remoteRes = await handleAnnotatorRequest(ID, {
    appHome: () => home,
    readTextFile: fs.readTextFile,
    writeTextFile: fs.writeTextFile,
    exec: async () => { throw Error('should not exec'); },
    focused: () => ({ space: 's-remote' }),
    spaces: () => [{ id: 's-remote', active: true, machine: 'vps' }],
    openOverlay: () => { throw Error('should not open'); },
    setShared: () => { throw Error('should not share'); },
    run: () => { throw Error('should not run'); },
  });
  assert.equal(remoteRes.ok, false);
  assert.equal(remoteRes.outcome, 'rejected');
  assert.equal(JSON.parse(fs.files.get(req.resultPath)).outcome, 'rejected');

  // Missing inbox entry / invalid id / mismatched id write nothing
  assert.equal((await handleAnnotatorRequest('bad-id', { appHome: () => home })).ok, false);
  const missing = await handleAnnotatorRequest('b'.repeat(48), {
    appHome: () => home,
    readTextFile: async () => null,
    writeTextFile: async () => { throw Error('must not write'); },
  });
  assert.equal(missing.ok, false);

  const mismatch = await handleAnnotatorRequest('c'.repeat(48), {
    appHome: () => home,
    readTextFile: async () => JSON.stringify({ ...req, id: ID }),
    writeTextFile: async () => { throw Error('must not write'); },
  });
  assert.equal(mismatch.ok, false);
});

test('handleAnnotatorRequest exits silently with zero side effects when ackPath was already claimed', async () => {
  const home = '/tmp/herdr-home';
  const cases = [
    { presentation: 'popup' },
    { presentation: 'panel' },
    { presentation: 'popup', action: 'enqueue', queueFile: 'src/app.js' },
    { presentation: 'popup', remoteSpace: true },
  ];

  for (const c of cases) {
    const req = {
      id: ID,
      repoRoot: '/repo',
      ...(c.action ? { action: c.action, queueFile: c.queueFile } : {}),
      surface: 'diff',
      file: null,
      presentation: c.presentation,
      ackPath: '/tmp/s-claimed/ack.json',
      resultPath: '/tmp/s-claimed/result.json',
    };
    const fallbackAck = JSON.stringify({ version: 1, requestId: ID, outcome: 'fallback' });
    const fs = makeMemoryFs({
      [inboxPath(home, ID)]: JSON.stringify(req),
      [req.ackPath]: fallbackAck,
    });

    const res = await handleAnnotatorRequest(ID, {
      appHome: () => home,
      readTextFile: fs.readTextFile,
      writeTextFile: fs.writeTextFile,
      exec: async () => { throw Error('exec must not run when ackPath is claimed'); },
      focused: () => ({ space: c.remoteSpace ? 's-remote' : 's1' }),
      spaces: () => [{ id: c.remoteSpace ? 's-remote' : 's1', active: true, machine: c.remoteSpace ? 'vps' : null }],
      openOverlay: () => { throw Error('openOverlay must not run when ackPath is claimed'); },
      setShared: () => { throw Error('setShared must not run when ackPath is claimed'); },
      run: () => { throw Error('run must not run when ackPath is claimed'); },
    });

    assert.equal(res.ok, false);
    assert.equal(res.outcome, 'claimed');
    assert.equal(fs.writes.length, 0);
    assert.equal(fs.files.get(req.ackPath), fallbackAck);
    assert.equal(fs.files.has(req.resultPath), false);
  }
});
