/**
 * Gem never uses picture emojis, only kaomoji. The persona asks for that, and
 * this makes sure of it: everything the model writes for Discord goes through
 * stripEmojis before it is sent.
 */

// One emoji, with its skin tone / presentation modifiers and any ZWJ-joined parts (family, profession and other combined emojis),
// or a flag (two regional indicators), along with a space in front of it.
// ©, ® and ™ are left alone: they are text unless asked otherwise.
const EMOJI = / ?(?![©®™])(?:\p{Extended_Pictographic}|\p{Regional_Indicator})(?:\p{Emoji_Modifier}|\uFE0F|\u20E3)*(?:\u200D\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\uFE0F)*)*/gu;
// Leftover presentation selectors and keycap marks (a keycap 1 becomes a plain 1)
const PRESENTATION = /[\uFE0F\u20E3]/g;

/**
 * @param {string} text
 * @returns {string} text without emojis
 */
function stripEmojis(text) {
    return String(text ?? '')
        .replace(EMOJI, '')
        .replace(PRESENTATION, '');
}

module.exports = { stripEmojis };
