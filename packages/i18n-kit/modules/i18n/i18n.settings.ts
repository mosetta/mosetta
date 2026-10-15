// What the i18n block's node keeps — checked against II18nSettings; the build puts it into the
// block's catalog entry.
import { settingsOf, z } from '@mosetta/settings';
import type { II18nSettings } from './i18nCommon';

const language = () => z.string().describe('a language code of the project ("en", "ru", "pt-BR")');

const byLanguage = z.record(
  language(),
  z.string().describe('the text in that language, in the form the setting that shows it takes — a heading\'s or a paragraph\'s text keeps its inline marks: **bold**, *italic*, `code`, [link](url)'),
).describe('one text by language code: {"en": "Hello", "ru": "Привет"} — the defaultLanguage entry is the original, the others its translations');

export const settings = settingsOf<II18nSettings>()(z.object({
  defaultLanguage: language().describe('the language the texts are originally written in ("en"), one of the project\'s languages; a value missing a translation shows its text in this one. Changing it changes what every translation is made from — rarely needed'),
  values: z.record(
    z.string().describe('the value\'s key, what references name: "t51", or after the block it was made for — "hero-title", "hero-image.alt"; letters, digits, _ . -'),
    byLanguage,
  ).describe('the texts: key → language code → text, {"t51": {"en": "Hello", "ru": "Привет"}}. Another block\'s setting shows a value through the reference {"$ref": "i18n/t51"} and reads it in the visitor\'s language, the original where the translation is missing. To change a translation, write that one language\'s text (values.t51.ru). To change the ORIGINAL (the defaultLanguage text), write the value\'s whole by-language map at once — the new original with every translation redone to match it ({"en": "Hi there", "ru": "Привет всем"}), or the new original alone, which leaves the value untranslated: translations of the old words must never stay beside new ones. A new text: a fresh key holding {"<defaultLanguage>": "…"}, then the setting set to {"$ref": "i18n/<key>"}'),
  instructions: z.string().optional().describe('the author\'s notes for the translator, plain text, sent with every translation request: what to keep in the original, the tone, the terms ("Keep the English example sentences in English. Address the reader informally.")'),
}).describe('The page\'s words in every language it serves: it draws nothing and takes no children — other blocks\' texts reference its values as {"$ref": "i18n/<key>"} and read them in the visitor\'s language. One in a page\'s root serves the whole page; a layout carries its own for its own words'));
