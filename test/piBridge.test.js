const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Collection } = require('discord.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bridge-'));

// A stand-in for pi: logs the run to the session file like pi does, and fails
// with pi's 402 output when handed a key that is out of credits.
const FAKE_PI = path.join(tmp, 'fake-pi.js');
fs.writeFileSync(FAKE_PI, `
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
const dir = args[args.indexOf('--session-dir') + 1], id = args[args.indexOf('--session-id') + 1];
const file = path.join(dir, 'x_' + id + '.jsonl');
const key = process.env.ABLITERATION_API_KEY;
let prompt = '';
process.stdin.on('data', d => prompt += d).on('end', () => {
    fs.mkdirSync(dir, { recursive: true });
    const log = e => fs.appendFileSync(file, JSON.stringify(e) + '\\n');
    if (!fs.existsSync(file)) log({ type: 'session', id });
    log({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: prompt }] } });
    if (key === 'broke') {
        log({ type: 'message', message: { role: 'assistant', content: [], stopReason: 'error' } });
        process.stderr.write('402: {"code":"insufficient_credits","type":"billing_error"}\\n');
        process.exit(1);
    }
    log({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } });
    process.stdout.write('answered with ' + key);
});
`);

process.env.GEMINI_KEYS = process.env.GEMINI_KEYS || 'test-key';
process.env.PI_SESSION_DIR = path.join(tmp, 'sessions');
process.env.PI_CWD = path.join(tmp, 'cwd');
process.env.PI_BIN = FAKE_PI;
process.env.PI_DM_USER_IDS = '42';
process.env.ABLITERATION_KEYS = 'broke, good';
process.env.ABLITERATION_KEY_STATE = path.join(tmp, 'key_state.json');
const piBridge = require('../utils/piBridge');
const abliterationKeys = require('../utils/abliterationKeys');
const { AbliterationKeyManager } = abliterationKeys;

const dm = (content, authorId = '42', guild = null) => ({
    content, guild, author: { id: authorId }, attachments: new Collection(),
    channel: { sendTyping: async () => { }, send: async () => { } },
    replies: [], reply(m) { this.replies.push(m); }
});

test('only DMs from pi users are routed to pi', () => {
    assert.equal(piBridge.handlesDM(dm('hi')), true);
    assert.equal(piBridge.handlesDM(dm('hi', '7')), false);
    assert.equal(piBridge.handlesDM(dm('hi', '42', { id: 'g' })), false);
});

test('the session persists until /clear', async () => {
    const first = piBridge.currentSession('42');
    assert.equal(piBridge.currentSession('42'), first);
    const msg = dm(' /CLEAR ');
    await piBridge.handleDM(msg);
    assert.equal(msg.replies.length, 1);
    const second = piBridge.currentSession('42');
    assert.notEqual(second, first);
    assert.equal(piBridge.currentSession('42'), second);
});

test('attachments are listed in the prompt', () => {
    const msg = dm('look');
    msg.attachments.set('1', { name: 'a.txt', contentType: 'text/plain', size: 3, url: 'https://cdn/a.txt' });
    assert.match(piBridge.buildPrompt(msg), /a\.txt .*https:\/\/cdn\/a\.txt/);
});

test('key manager rotates on credit, rate and auth errors only, and remembers its place', () => {
    const keys = new AbliterationKeyManager();
    assert.equal(keys.currentKey(), 'broke');
    assert.ok(keys.isRotatable('402: {"code":"insufficient_credits"}'));
    assert.ok(keys.isRotatable('429: too many requests'));
    assert.ok(keys.isRotatable('401: {"code":"invalid_api_key","type":"auth_error"}'));
    assert.ok(!keys.isRotatable('500: internal error'));
    assert.ok(!keys.isRotatable('pi timed out after 30 minutes'));
    keys.rotateKey();
    assert.equal(keys.currentKey(), 'good');
    assert.equal(new AbliterationKeyManager().currentKey(), 'good');
    keys.rotateKey();
    assert.equal(keys.currentKey(), 'broke');
});

test('an exhausted key rotates to the next one without repeating the message', async () => {
    abliterationKeys.currentIndex = 0;
    const sessionId = 'rotation-test';
    assert.equal(await piBridge.runWithKeyRotation(sessionId, 'first'), 'answered with good');
    assert.equal(abliterationKeys.currentKey(), 'good');

    const file = path.join(process.env.PI_SESSION_DIR, `x_${sessionId}.jsonl`);
    const entries = fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(entries.filter(e => e.type === 'session').length, 1);
    assert.deepEqual(entries.filter(e => e.message?.role === 'user').map(e => e.message.content[0].text), ['first']);
    assert.ok(!entries.some(e => e.message?.stopReason === 'error'));
});

test('when every key is exhausted the error says so', async () => {
    abliterationKeys.keys = ['broke'];
    abliterationKeys.currentIndex = 0;
    await assert.rejects(piBridge.runWithKeyRotation('all-broke', 'hello'), /All Abliteration API keys exhausted/);
});
