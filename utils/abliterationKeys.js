const fs = require('fs');
const path = require('path');

// Remembers which key is current across restarts, and lets scripts/abliterationKey.js
// (pi's apiKey command in ~/.pi/agent/models.json) hand terminal pi runs the same key.
const STATE_FILE = process.env.ABLITERATION_KEY_STATE || path.join(__dirname, '..', 'pi_sessions', 'key_state.json');

// Out of credits (402), rate limited (429) or a dead key (401): the next key may still work
const ROTATABLE = /^(401|402|429):|"type":"(billing_error|auth_error|rate_limit_error)"|insufficient_credits|invalid_api_key/m;

class AbliterationKeyManager {
    constructor() {
        // Parse the comma-separated keys from the .env file
        this.keys = (process.env.ABLITERATION_KEYS || '').split(',').map(k => k.trim()).filter(k => k);
        this.currentIndex = this.loadIndex();
    }

    loadIndex() {
        try {
            const index = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).index;
            return Number.isInteger(index) && index >= 0 && index < this.keys.length ? index : 0;
        } catch {
            return 0;
        }
    }

    currentKey() {
        if (this.keys.length === 0) throw new Error('No Abliteration API keys found in .env (ABLITERATION_KEYS)');
        return this.keys[this.currentIndex];
    }

    rotateKey() {
        this.currentIndex = (this.currentIndex + 1) % this.keys.length;
        try {
            fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
            fs.writeFileSync(STATE_FILE, JSON.stringify({ index: this.currentIndex }));
        } catch (e) {
            console.error('[pi] Could not save Abliteration key index:', e.message);
        }
        console.log(`[pi] Switched to Abliteration key index ${this.currentIndex}`);
    }

    isRotatable(errorText) {
        return ROTATABLE.test(errorText || '');
    }
}

module.exports = new AbliterationKeyManager();
module.exports.AbliterationKeyManager = AbliterationKeyManager;
