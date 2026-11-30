// pi's apiKey command for the abliteration provider (see ~/.pi/agent/models.json).
// Gembot pins a key per run through ABLITERATION_API_KEY; plain terminal pi runs
// get whichever key in ABLITERATION_KEYS gembot last rotated to.
const path = require('path');

if (process.env.ABLITERATION_API_KEY) {
    process.stdout.write(process.env.ABLITERATION_API_KEY);
} else {
    try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch (e) { /* no .env: use the real environment */ }
    process.stdout.write(require('../utils/abliterationKeys').currentKey());
}
