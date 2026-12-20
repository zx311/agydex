// Deterministic offline ACP stdio fixture (never launches a model or accesses network).
const readline = require('node:readline');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

const emit = message => process.stdout.write(JSON.stringify(message) + '\n');
let sessionId;
let cwd = '';
let mode = 'plan';
let model = 'gemini-4-neon-high';
let effort = 'high';
let reqSerial = 1000;
const pendingPerm = new Map();
let activePromptId = null;

readline.createInterface({input: process.stdin}).on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const waiter = pendingPerm.get(msg.id);
    if (waiter) {
      pendingPerm.delete(msg.id);
      waiter(msg.result);
    }
    return;
  }
  const {id, method, params} = msg;
  const reply = result => emit({jsonrpc: '2.0', id, result});
  if (method === 'initialize') {
    return reply({
      protocolVersion: 1,
      agentCapabilities: {loadSession: true, sessionCapabilities: {load: {}, resume: {}}},
      agentInfo: {name: 'Offline AGY ACP Fixture', version: '1.5.25'}
    });
  }
  if (method === 'session/new') {
    sessionId = randomUUID();
    cwd = params.cwd;
    return reply({sessionId});
  }
  if (method === 'session/load') {
    sessionId = params.sessionId;
    cwd = params.cwd;
    return reply({sessionId});
  }
  if (method === 'session/set_config_option') {
    if (params.value === 'unsupported') return emit({jsonrpc:'2.0', id, error:{code:-32601, message:'method not found'}});
    if (params.value === 'malformed') return reply({configOptions:{}});
    if (params.value === 'split-max') return reply({configOptions:[
      {id:'model', currentValue:'split'}, {id:'thought_level', currentValue:'max'}
    ]});
    if (params.value === 'managed-model') return reply({configOptions:[
      {id:'model', currentValue:'managed-model'}, {id:'thought_level', options:[]}
    ]});
    if (params.value === 'removed') return emit({jsonrpc:'2.0', id, error:{code:-32602, message:'invalid model'}});
    if (params.value === 'mismatch') return reply({configOptions:[{id:params.configId, currentValue:'other'}]});
    if (params.configId === 'mode') mode = params.value;
    if (params.configId === 'model') {
      model = params.value;
      if (model === 'family-max') effort = 'max';
    }
    if (params.configId === 'thought_level' && params.value === 'medium') return reply({configOptions:[{id:'mode', currentValue:mode}]});
    if (params.configId === 'thought_level') effort = params.value;
    return reply({});
  }
  if (method === 'session/cancel') {
    if (activePromptId !== null) {
      const pid = activePromptId;
      activePromptId = null;
      emit({jsonrpc: '2.0', id: pid, result: {stopReason: 'cancelled'}});
    }
    return;
  }
  if (method === 'session/prompt') {
    const text = params.prompt?.[0]?.text ?? '';
    if (text.includes('WAIT_FOR_CANCEL')) {
      activePromptId = id;
      return;
    }
    const finishPrompt = answer => {
      emit({jsonrpc: '2.0', method: 'session/update', params: {
        sessionId,
        update: {sessionUpdate: 'usage_update', used: 420, size: 1048576}
      }});
      emit({jsonrpc: '2.0', method: 'session/update', params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {type: 'text', text: JSON.stringify({taskStatus: 'completed', answer, summary: text.includes('WITH_SUMMARY') ? 'short' : null, testsRun: [], untested: []})}
        }
      }});
      reply({stopReason: 'end_turn'});
    };
    if (text.includes('TRY_OUTSIDE_WRITE') || text.includes('TRY_VALID_WRITE')) {
      const target = text.includes('TRY_OUTSIDE_WRITE')
        ? path.join(path.dirname(cwd), 'escape.txt')
        : path.join(cwd, 'edited.txt');
      const pid = ++reqSerial;
      pendingPerm.set(pid, res => {
        if (/OTHER_SESSION|ONLY_ALWAYS/.test(text)) {
          require('node:assert/strict').deepEqual(res, {outcome:{outcome:'cancelled'}});
        }
        const approved = res?.outcome?.optionId === 'allow_once' || res?.outcome?.optionId === 'permanent';
        finishPrompt(`mode=${mode};model=${model};effort=${effort};approved=${approved}`);
      });
      emit({
        jsonrpc: '2.0',
        id: pid,
        method: 'session/request_permission',
        params: {
          sessionId: text.includes('OTHER_SESSION') ? randomUUID() : sessionId,
          toolCall: {title: 'write_file', rawInput: {Path: target}},
          options: text.includes('ONLY_ALWAYS') ? [{kind:'allow_always', optionId:'permanent'}] : [
            {optionId: 'allow_once', kind: 'allow_once'},
            {optionId: 'reject_once', kind: 'reject_once'}
          ]
        }
      });
      return;
    }
    return finishPrompt(`mode=${mode};model=${model};effort=${effort}`);
  }
});
