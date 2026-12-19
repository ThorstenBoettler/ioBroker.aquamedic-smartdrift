'use strict';

/*
 * Names and descriptions of the objects in all languages of ioBroker. The texts are in
 * lib/i18n/<language>.json, keyed by the English text, like the texts of the settings in admin/i18n.
 */

/** Languages of ioBroker, English first. */
const LANGUAGES = Object.freeze(['en', 'de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh-cn']);

/**
 * Language -> English text -> translation.
 *
 * @type {Readonly<Record<string, Record<string, string>>>}
 */
const WORDS = Object.freeze({
    en: require('./i18n/en.json'),
    de: require('./i18n/de.json'),
    ru: require('./i18n/ru.json'),
    pt: require('./i18n/pt.json'),
    nl: require('./i18n/nl.json'),
    fr: require('./i18n/fr.json'),
    it: require('./i18n/it.json'),
    es: require('./i18n/es.json'),
    pl: require('./i18n/pl.json'),
    uk: require('./i18n/uk.json'),
    'zh-cn': require('./i18n/zh-cn.json'),
});

/**
 * A text in all languages of ioBroker.
 *
 * @param {string} text English text, a key of the language files
 * @returns {ioBroker.Translated} the text in every language
 */
function translated(text) {
    if (!Object.prototype.hasOwnProperty.call(WORDS.en, text)) {
        throw new Error(`no translations for "${text}"`);
    }
    /** @type {Record<string, string>} */
    const out = {};
    for (const lang of LANGUAGES) {
        out[lang] = WORDS[lang][text] || text;
    }
    return /** @type {ioBroker.Translated} */ (out);
}

module.exports = { LANGUAGES, WORDS, translated };
