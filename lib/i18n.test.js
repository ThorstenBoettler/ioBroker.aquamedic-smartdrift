'use strict';

const assert = require('node:assert/strict');
const { LANGUAGES, WORDS, translated } = require('./i18n');

describe('i18n', () => {
    const keys = Object.keys(WORDS.en);

    it('has every text in all languages of ioBroker', () => {
        assert.deepEqual(Object.keys(WORDS).sort(), [...LANGUAGES].sort());
        for (const lang of LANGUAGES) {
            assert.deepEqual(Object.keys(WORDS[lang]).sort(), [...keys].sort(), lang);
            for (const key of keys) {
                const text = WORDS[lang][key];
                assert.ok(typeof text === 'string' && text.trim() !== '', `${lang}: ${key}`);
            }
        }
    });

    it('keys the English file by its own text', () => {
        for (const key of keys) {
            assert.equal(WORDS.en[key], key);
        }
    });

    it('translates longer texts instead of copying the English one', () => {
        for (const key of keys.filter(k => k.includes(' '))) {
            for (const lang of LANGUAGES.filter(l => l !== 'en')) {
                assert.notEqual(WORDS[lang][key], key, `${lang}: ${key}`);
            }
        }
    });

    it('returns a text in every language and refuses unknown texts', () => {
        const name = translated('Wave form');
        assert.deepEqual(Object.keys(name), [...LANGUAGES]);
        assert.equal(name.de, 'Wellenform');
        assert.throws(() => translated('No such text'), /no translations/);
    });
});
