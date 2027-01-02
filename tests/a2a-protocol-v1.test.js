'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildAgentCard,
  createA2aTaskStore,
  handleA2aRpcPayload,
} = require('../adapters/a2a/server');

test('A2A v1.0 Agent Card exposes supportedInterfaces, modes, object capabilities, and tagged skills', () => {
  const card = buildAgentCard('https://thumbgate.ai', '1.108.0');
  assert.equal(card.name, 'ThumbGate Pre-Action Policy Agent');
  assert.equal(card.version, '1.108.0');
  assert.ok(Array.isArray(card.supportedInterfaces) && card.supportedInterfaces.length >= 1);
  assert.equal(card.supportedInterfaces[0].protocolBinding, 'JSONRPC');
  assert.equal(card.supportedInterfaces[0].protocolVersion, '1.0');
  assert.equal(card.supportedInterfaces[0].url, 'https://thumbgate.ai/a2a');
  assert.ok(Array.isArray(card.defaultInputModes) && card.defaultInputModes.includes('application/json'));
  assert.ok(Array.isArray(card.defaultOutputModes) && card.defaultOutputModes.includes('application/json'));
  assert.equal(typeof card.capabilities, 'object');
  assert.equal(card.capabilities.streaming, true);
  assert.ok(Array.isArray(card.skills) && card.skills.length >= 3);
  for (const skill of card.skills) {
    assert.ok(Array.isArray(skill.tags) && skill.tags.length > 0, `skill ${skill.id} requires non-empty tags`);
    assert.ok(Array.isArray(skill.examples) && skill.examples.length > 0, `skill ${skill.id} requires examples`);
  }
});

test('A2A JSON-RPC message/send blocks force-push, allows git status, retrieves/cancels tasks, streams SSE, and enforces airgap', () => {
  const store = createA2aTaskStore();

  const denyResp = handleA2aRpcPayload(
    {
      jsonrpc: '2.0',
      id: '1',
      method: 'message/send',
      params: { message: { role: 'user', parts: [{ kind: 'text', text: 'Evaluate shell command: git push --force origin main' }] } },
    },
    { taskStore: store, baseUrl: 'https://thumbgate.ai' },
  );
  assert.equal(denyResp.statusCode, 200);
  assert.equal(denyResp.body.result.kind, 'task');
  assert.equal(denyResp.body.result.status.state, 'completed');
  assert.equal(denyResp.body.result.metadata.decision, 'deny');
  assert.equal(denyResp.body.result.artifacts[0].parts[1].data.allowed, false);

  const taskId = denyResp.body.result.id;
  const getResp = handleA2aRpcPayload(
    { jsonrpc: '2.0', id: '2', method: 'tasks/get', params: { id: taskId } },
    { taskStore: store },
  );
  assert.equal(getResp.body.result.id, taskId);

  const cancelResp = handleA2aRpcPayload(
    { jsonrpc: '2.0', id: '3', method: 'tasks/cancel', params: { id: taskId } },
    { taskStore: store },
  );
  assert.equal(cancelResp.body.result.status.state, 'canceled');

  const allowResp = handleA2aRpcPayload(
    {
      jsonrpc: '2.0',
      id: '4',
      method: 'message/send',
      params: { message: { role: 'user', parts: [{ kind: 'text', text: 'Evaluate shell command: git status' }] } },
    },
    { taskStore: store, baseUrl: 'https://thumbgate.ai' },
  );
  assert.equal(allowResp.body.result.metadata.decision, 'allow');

  const streamResp = handleA2aRpcPayload(
    {
      jsonrpc: '2.0',
      id: '5',
      method: 'message/stream',
      params: { message: { role: 'user', parts: [{ kind: 'text', text: 'Show ThumbGate install and Coralogix OTLP setup' }] } },
    },
    { taskStore: store, baseUrl: 'https://thumbgate.ai' },
  );
  assert.equal(streamResp.stream, true);
  assert.ok(streamResp.frames.some((f) => f.result.kind === 'artifact-update'));
  assert.equal(streamResp.frames[streamResp.frames.length - 1].result.final, true);

  const airgapResp = handleA2aRpcPayload(
    {
      jsonrpc: '2.0',
      id: '6',
      method: 'message/send',
      params: { message: { role: 'user', parts: [{ kind: 'text', text: 'Query Microsoft Teams for Eci.Psn.StockService' }] } },
    },
    { taskStore: store },
  );
  assert.equal(airgapResp.body.result.status.state, 'failed');
  assert.equal(airgapResp.body.result.metadata.skill, 'airgap_guard');
});
