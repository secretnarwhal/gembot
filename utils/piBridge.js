const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const crypto = require('crypto');
const { splitMessage } = require('./conversation');
const abliterationKeys = require('./abliterationKeys');

// DMs from these users go to a persistent pi chat instead of Gemini.
// Defaults to the bot owners; set PI_DM_USER_IDS to override.
const piUserIds = () => new Set(
    (process.env.PI_DM_USER_IDS ?? process.env.BOT_OWNER_IDS ?? '').split(',').map(id => id.trim()).filter(Boolean)
);

const PI_BIN = process.env.PI_BIN || path.join(os.homedir(), '.local', 'bin', 'pi');
const PI_CWD = process.env.PI_CWD || path.join(os.homedir(), 'pi-workspace');
const SESSION_DIR = process.env.PI_SESSION_DIR || path.join(__dirname, '..', 'pi_sessions');
const STATE_FILE = path.join(SESSION_DIR, 'current.json');
const TIMEOUT_MS = Number(process.env.PI_TIMEOUT_MS) || 30 * 60 * 1000;
const CLEAR_COMMAND = /^\/clear$/i;

function readState() {
    try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}

function writeState(state) {
    fs.mkdirSync(SESSION_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function newSessionId(userId) {
    return `dm-${userId}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
}

/** The user's current pi session id, created on first use and kept until /clear. */
function currentSession(userId) {
    const state = readState();
    if (!state[userId]) {
        state[userId] = newSessionId(userId);
        writeState(state);
    }
    return state[userId];
}

function clearSession(userId) {
    const state = readState();
    state[userId] = newSessionId(userId);
    writeState(state);
    return state[userId];
}

function handlesDM(message) {
    return !message.guild && piUserIds().has(message.author.id);
}

/**
 * Run one pi turn in the given session; the prompt goes over stdin so `@`/`-` aren't parsed as flags.
 * The key goes in through the environment (read by scripts/abliterationKey.js), never argv, so `ps` can't see it.
 */
function runPi(sessionId, prompt, apiKey) {
    return new Promise((resolve, reject) => {
        fs.mkdirSync(PI_CWD, { recursive: true });
        const child = spawn(process.execPath, [PI_BIN, '-p', '--session-dir', SESSION_DIR, '--session-id', sessionId], {
            cwd: PI_CWD,
            env: { ...process.env, ABLITERATION_API_KEY: apiKey },
            stdio: ['pipe', 'pipe', 'pipe']
        });
        let stdout = '', stderr = '';
        const timer = setTimeout(() => {
            stderr += `\npi timed out after ${Math.round(TIMEOUT_MS / 60000)} minutes`;
            child.kill('SIGTERM');
        }, TIMEOUT_MS);
        child.stdout.on('data', d => { stdout += d; });
        child.stderr.on('data', d => { stderr += d; });
        child.on('error', err => { clearTimeout(timer); reject(err); });
        child.on('close', code => {
            clearTimeout(timer);
            if (code === 0) return resolve(stdout.trim());
            // "creating a new session" is an expected notice, not an error
            const detail = stderr.split('\n').filter(l => l.trim() && !/No project session found/.test(l)).slice(-15).join('\n');
            reject(Object.assign(new Error(detail || `pi exited with code ${code}`), { stderr }));
        });
        child.stdin.end(prompt);
    });
}

function sessionFile(sessionId) {
    try {
        const name = fs.readdirSync(SESSION_DIR).find(n => n.endsWith(`_${sessionId}.jsonl`));
        return name ? path.join(SESSION_DIR, name) : null;
    } catch {
        return null;
    }
}

function snapshotSession(sessionId) {
    const file = sessionFile(sessionId);
    return { existed: Boolean(file), size: file ? fs.statSync(file).size : 0 };
}

/** Entries pi appended to the session since the snapshot. */
function entriesSince(sessionId, snapshot) {
    const file = sessionFile(sessionId);
    if (!file) return [];
    const appended = fs.readFileSync(file).subarray(snapshot.size).toString('utf8');
    return appended.split('\n').filter(Boolean).flatMap(line => {
        try { return [JSON.parse(line)]; } catch { return []; }
    });
}

/** Did the failed run get any real assistant output (e.g. tool calls) before the key died? */
function madeProgress(sessionId, snapshot) {
    return entriesSince(sessionId, snapshot).some(e =>
        e.type === 'message' && e.message?.role === 'assistant' && e.message.content?.length > 0);
}

/** Drop what a failed run appended, so the retry doesn't send the user's message twice. */
function rollbackSession(sessionId, snapshot) {
    const file = sessionFile(sessionId);
    if (!file) return;
    if (snapshot.existed) fs.truncateSync(file, snapshot.size);
    else fs.rmSync(file);
}

const CONTINUE_PROMPT = 'Your previous response was cut off by an API error. Continue where you left off.';

/**
 * Like geminiManager.generateContentWithRotation: when a key is out of credits, rate
 * limited or dead, rotate to the next one and retry, giving each key one chance.
 */
async function runWithKeyRotation(sessionId, prompt) {
    let lastError = null;
    let nextPrompt = prompt;

    for (let attempt = 0; attempt < Math.max(abliterationKeys.keys.length, 1); attempt++) {
        const snapshot = snapshotSession(sessionId);
        try {
            return await runPi(sessionId, nextPrompt, abliterationKeys.currentKey());
        } catch (error) {
            if (!abliterationKeys.isRotatable(error.stderr)) throw error;
            console.log(`[pi] Abliteration key index ${abliterationKeys.currentIndex} is exhausted/rate limited.`);
            lastError = error;
            // Keep partial work (tool calls already ran) and ask pi to carry on; otherwise resend cleanly
            if (madeProgress(sessionId, snapshot)) nextPrompt = CONTINUE_PROMPT;
            else rollbackSession(sessionId, snapshot);
            abliterationKeys.rotateKey();
        }
    }

    throw new Error(`All Abliteration API keys exhausted. Last error: ${lastError?.message}`);
}

function buildPrompt(message) {
    const parts = [message.content];
    const files = [...message.attachments.values()];
    if (files.length) {
        parts.push('', 'Attachments (download with curl if needed):');
        for (const f of files) parts.push(`- ${f.name} (${f.contentType || 'unknown type'}, ${f.size} bytes): ${f.url}`);
    }
    return parts.join('\n').trim();
}

// One pi run per user at a time, so two processes never write the same session file
const queues = new Map();

async function handleDM(message) {
    const userId = message.author.id;

    if (CLEAR_COMMAND.test(message.content.trim())) {
        clearSession(userId);
        return message.reply('🧹 Started a fresh pi chat.');
    }

    const prompt = buildPrompt(message);
    if (!prompt) return;

    const previous = queues.get(userId) || Promise.resolve();
    const run = previous.catch(() => { }).then(async () => {
        await message.channel.sendTyping().catch(() => { });
        const typing = setInterval(() => message.channel.sendTyping().catch(() => { }), 8000);
        try {
            const text = await runWithKeyRotation(currentSession(userId), prompt);
            const chunks = splitMessage(text || '(pi returned no text)');
            for (let i = 0; i < chunks.length; i++) {
                if (i === 0) await message.reply(chunks[i]);
                else await message.channel.send(chunks[i]);
            }
        } catch (error) {
            console.error('[pi] DM run failed:', error);
            await message.reply(`pi error:\n\`\`\`\n${error.message.slice(0, 1800)}\n\`\`\``).catch(() => { });
        } finally {
            clearInterval(typing);
        }
    });
    queues.set(userId, run);
    run.finally(() => { if (queues.get(userId) === run) queues.delete(userId); });
    return run;
}

module.exports = {
    handlesDM, handleDM, currentSession, clearSession, buildPrompt, runWithKeyRotation,
    snapshotSession, rollbackSession, madeProgress, SESSION_DIR
};
