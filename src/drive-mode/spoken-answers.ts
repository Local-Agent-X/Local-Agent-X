/**
 * What people say for yes, no and stop in the languages Agent X is spoken to in
 * besides English: closed lists, matched as the whole utterance. English is read
 * where it always was (server/voice-spoken-approval.ts, confirm.ts), and its
 * words are not here: Spanish and Italian "no" is an English no already.
 *
 * Read by voice-spoken-approval.ts (yes, no, and a refusal while a card waits in
 * the app) and confirm.ts (yes). The orb's
 * page stops a turn itself and cannot import this file, so the `stop` words are
 * written a second time in public/js/drive-orb/voice.js (ORB_STOP_WORDS);
 * test/drive-orb-voice.test.ts fails when the two differ.
 *
 * A yes runs something that may not be undone, so a word that commonly says
 * something else is not one, and the user is asked again: "ja" (also a written
 * laugh in Spanish), "si" (also "if"), "sim" (also an English word and a name),
 * "d'accord", "vale", "хорошо" and "ठीक है" (also a mere "I see"), "大丈夫です" and
 * "結構です" (also "no, thank you"). Speech-to-text does not say which language it
 * heard, so none of them can be settled that way. Bare "네", "예", "はい" and "好的"
 * can also mean only "I am listening"; they are yes here all the same, because
 * they are the ordinary yes to a direct question, and a question was just asked.
 *
 * A wrong no or stop only asks or stops, so those lists may hold a word with a
 * second meaning. Some are English words or names ("para", "pare", "non", "nee",
 * "detente", "basta"): said alone in English they were unclear and now decline an
 * approval, and the stop words among them stop the orb's turn. Nothing else about
 * English changes.
 */
interface LanguageAnswers { yes: readonly string[]; no: readonly string[]; stop: readonly string[] }

export const SPOKEN_ANSWERS: Readonly<Record<string, LanguageAnswers>> = {
  // "sí" only with its accent, or beside words that leave no "if".
  Spanish: {
    yes: ["sí", "sí, por favor", "si, por favor", "sí, adelante", "sí, hazlo", "confirmo"],
    no: ["no, gracias", "cancelar", "espera"],
    stop: ["para", "detente", "basta", "cancela"],
  },
  French: {
    yes: ["oui", "oui, s'il te plaît", "oui, s'il te plait", "oui, s'il vous plaît", "oui, s'il vous plait", "oui, vas-y", "oui, allez-y", "je confirme"],
    no: ["non", "non merci", "surtout pas", "pas encore", "attends", "attendez"],
    stop: ["arrête", "arrete", "arrêtez", "arretez", "annule", "annulez"],
  },
  // Never a bare "ja".
  German: {
    yes: ["ja, bitte", "ja, gerne", "ja, gern", "ja, mach das", "jawohl", "ich bestätige"],
    no: ["nein", "nein danke", "nee", "nö", "noch nicht", "lieber nicht", "warte"],
    stop: ["stopp", "hör auf", "aufhören", "abbrechen"],
  },
  // Never a bare "sim".
  Portuguese: {
    yes: ["sim, por favor", "sim, pode", "pode sim", "confirmo"],
    no: ["não", "nao", "não, obrigado", "não, obrigada", "ainda não", "espera", "cancelar"],
    stop: ["para", "pare", "basta", "cancela"],
  },
  Italian: {
    yes: ["sì", "sì, per favore", "si, per favore", "sì, grazie", "sì, procedi", "confermo"],
    no: ["no, grazie", "aspetta", "non ancora"],
    stop: ["ferma", "fermati", "basta", "annulla"],
  },
  Russian: {
    yes: ["да", "да, пожалуйста", "подтверждаю"],
    no: ["нет", "нет, спасибо", "не надо", "не нужно", "подожди", "подождите"],
    stop: ["стоп", "стой", "хватит", "остановись", "отмена"],
  },
  // Not "是", "好", "对" or "行": is, good, right, a line of text.
  Chinese: {
    yes: ["是的", "好的", "可以", "确认"],
    no: ["不", "不要", "不行", "不用", "不用了", "不可以", "别", "算了", "等一下"],
    stop: ["停", "停下", "停止", "取消"],
  },
  // Not "ええ" or "うん", which are also how one listens.
  Japanese: {
    yes: ["はい", "はい、お願いします", "はい、お願い"],
    no: ["いいえ", "いえ", "いや", "だめ", "ダメ", "駄目", "待って", "待ってください"],
    stop: ["やめて", "やめてください", "止めて", "止めてください", "止まって", "停止", "ストップ", "キャンセル"],
  },
  Korean: {
    yes: ["네", "예", "네, 해 주세요", "네, 해주세요", "네, 부탁해요"],
    no: ["아니요", "아니오", "아뇨", "아니", "안 돼", "안돼", "안 돼요", "안돼요", "하지 마", "하지마", "하지 마세요", "잠깐만", "잠깐만요"],
    stop: ["그만", "멈춰", "멈추세요", "중지", "정지", "취소"],
  },
  // Vowel marks are written out: other marks on the same letters are other words.
  Arabic: {
    yes: ["نعم", "نَعَم", "نَعَمْ", "نعم من فضلك", "أيوه", "ايوه", "أيوة", "ايوة", "موافق"],
    no: ["لا", "لَا", "لأ", "لا شكرا", "لا شكراً", "كلا", "انتظر"],
    stop: ["توقف", "قف", "كفى", "إلغاء", "الغاء"],
  },
  // "हाँ" and "हां" are two spellings of one word.
  Hindi: {
    yes: ["हाँ", "हां", "जी हाँ", "जी हां", "हाँ, कर दो", "हां, कर दो"],
    no: ["नहीं", "नही", "जी नहीं", "अभी नहीं", "मत करो"],
    stop: ["रुको", "रुकिए", "रुक जाओ", "बंद करो", "रद्द करो"],
  },
};

const CJK = "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}ー]";
const GAP_IN_CJK = new RegExp(`(?<=${CJK}) (?=${CJK})`, "gu");

/** An utterance without what speech-to-text adds and no word depends on: case,
 *  how an accent is encoded, punctuation, invisible marks, and spaces inside
 *  Chinese and Japanese. An accent, a vowel mark, a digit or an emoji stays. */
export function plainWords(text: string): string {
  return text.normalize("NFC").toLowerCase().replace(/\p{Cf}/gu, "").replace(/[\p{P}\s]+/gu, " ").trim().replace(GAP_IN_CJK, "");
}

const LISTS = Object.values(SPOKEN_ANSWERS);
const plainSet = (phrases: readonly string[]): ReadonlySet<string> => new Set(phrases.map(plainWords));

/** Every language's stop words, as plainWords writes them. */
export const SPOKEN_STOP_WORDS: readonly string[] = [...plainSet(LISTS.flatMap((l) => l.stop))];
const YES = plainSet(LISTS.flatMap((l) => l.yes));
/** A stop said to a question is a no. */
const NO = plainSet([...LISTS.flatMap((l) => l.no), ...SPOKEN_STOP_WORDS]);

/** Of the no words, those that only say "wait" or "not yet". To a question just
 *  asked they are a no; while a card waits in the app they leave it waiting, as
 *  the English "wait" does. */
const NOT_YET = plainSet([
  "espera", "pas encore", "attends", "attendez", "noch nicht", "warte", "ainda não", "aspetta", "non ancora", "подожди", "подождите",
  "等一下", "待って", "待ってください", "잠깐만", "잠깐만요", "انتظر", "अभी नहीं",
]);

const ASKED = /[?？؟¿⁇⁈⁉﹖︖⸮‽]/;
/** How a sentence that was finished ends: with nothing, one full stop or
 *  exclamation marks, whatever quotes, brackets and spaces stand around them. */
const FINISHED = /^(?:[.。．｡।॥۔]|[!！﹗︕‼¡]+)?$/;

/** Is this a finished statement? Not a question ("네?" is "pardon?"), and not
 *  words that trail off in an ellipsis, a comma, a colon or a dash of any form:
 *  speech is cut at pauses, so "да…" may be the start of "да… но не сейчас".
 *  English is not held to this: "yes," is a yes, as it always was. */
export function saidOutright(text: string): boolean {
  const end = /[\p{P}\s\p{Cf}]*$/u.exec(text)?.[0] ?? "";
  return !ASKED.test(text) && FINISHED.test(end.replace(/[\s\p{Cf}\p{Ps}\p{Pe}\p{Pi}\p{Pf}"']/gu, ""));
}

/** The yes or no this whole utterance is in one of the lists, or null. */
export function listedAnswer(text: string): "yes" | "no" | null {
  if (!saidOutright(text)) return null;
  const words = plainWords(text);
  if (NO.has(words)) return "no";
  return YES.has(words) ? "yes" : null;
}

/** Does this whole utterance refuse in one of the lists: a no that says more
 *  than "wait"? */
export function listedRefusal(text: string): boolean {
  return listedAnswer(text) === "no" && !NOT_YET.has(plainWords(text));
}
