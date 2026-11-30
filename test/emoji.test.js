const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { stripEmojis } = require('../utils/emoji');

const cp = (...points) => String.fromCodePoint(...points);

describe('stripEmojis', () => {
    test('removes emojis and the space in front of them', () => {
        assert.equal(stripEmojis(`what's up, sweetie-pie? ${cp(0x2728)}`), "what's up, sweetie-pie?");
        assert.equal(stripEmojis(`hi ${cp(0x1F602)} there`), 'hi there');
        assert.equal(stripEmojis(`lol ${cp(0x1F602, 0x1F602, 0x1F480)}`), 'lol');
    });

    test('removes whole sequences: skin tones, ZWJ combinations, flags, keycaps', () => {
        assert.equal(stripEmojis(`a ${cp(0x1F469, 0x1F3FD, 0x200D, 0x1F4BB)} b`), 'a b');
        assert.equal(stripEmojis(`a ${cp(0x2764, 0xFE0F, 0x200D, 0x1F525)} b`), 'a b');
        assert.equal(stripEmojis(`go ${cp(0x1F1FA, 0x1F1F8)} team`), 'go team');
        assert.equal(stripEmojis(`press 1${cp(0xFE0F, 0x20E3)} now`), 'press 1 now');
    });

    test('symbols Discord draws as emojis go too', () => {
        assert.equal(stripEmojis(`x ${cp(0x2665)} ${cp(0x263A)} ${cp(0x2714)} ${cp(0x25B6)}`), 'x');
    });

    test('leaves kaomoji, text symbols and markdown alone', () => {
        const kaomoji = fs.readFileSync(path.join(__dirname, '..', 'kaomoji.txt'), 'utf8');
        assert.equal(stripEmojis(kaomoji), kaomoji);
        assert.equal(stripEmojis('© 2026 Gem™ ® ✧ ♡ ☆ ★'), '© 2026 Gem™ ® ✧ ♡ ☆ ★');
        assert.equal(stripEmojis('**bold** `code`\n    indented'), '**bold** `code`\n    indented');
    });
});
