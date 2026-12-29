/**
 * What a field that takes a card is called. `autocomplete="cc-…"` is how a page
 * tells the browser so; many shops leave it out and only their own name, id,
 * label or placeholder says it. A field is named the way it is for the person
 * filling it, so unlike a button's words these say what the field is for.
 *
 * One word proves little: an email's "Cc", a library card, a sign-in's
 * security code. A card form is a card NUMBER with an EXPIRY or a security
 * CODE beside it, wherever on the page each stands (payment-page.ts puts them
 * together). Only `cvc` and `cvv` mean nothing but a card on their own.
 *
 * Read in the page (payment-page-script.ts), so each is kept as a regular
 * expression that says the same there. The text is in lower case, without
 * accents, with camelCase and separators turned into spaces.
 */
export const CARD_FIELD_WORDS = {
  number: new RegExp([
    String.raw`\b(?:cc|card|credit ?card|debit ?card)(?: ?(?:num(?:ber)?|nr)| no)\b`,
    "kartennummer|kartennr|karten nummer|kreditkarten?nummer|kortnummer|kortnr|kaartnummer|korttinumero|numer karty|kart numarasi",
    String.raw`\b(?:numero|num|no|n) ?(?:de |du |da |do |di |della )?(?:la |votre |tu |su |seu )?(?:carte|tarjeta|cartao|carta)\b`,
    "カード ?番号|卡号|卡號|카드 ?번호|номер карты",
    String.raw`^[\dx•*]{4}(?: [\dx•*]{4}){3}$`,
  ].join("|")),
  expiry: new RegExp([
    String.raw`\b(?:cc|card)? ?exp(?:iry|iration|ires|iring|date|month|year|mo|yr)?\b`,
    String.raw`\bmm ?(?:yy|yyyy|aa|aaaa|jj|jjjj|rr)\b|valid (?:thru|through|until|to)\b`,
    "gultig bis|ablauf|vervaldatum|caducidad|vencimiento|validade|scadenza|utgangsdatum|giltig|udlob|utlop|data waznosci|son kullanma",
    "有効期限|有效期|유효 ?기간|срок действия",
  ].join("|")),
  code: new RegExp([
    "security code|card code|card verification|prufnummer|prufziffer|sicherheitscode|kontrollziffer|cryptogramme|codigo de seguridad|codigo de seguranca|codice di sicurezza|beveiligingscode|sakerhetskod|sikkerhetskode",
    "セキュリティ ?コード|安全码|安全碼|보안 ?코드",
  ].join("|")),
  /** A card on their own. */
  codeOfACard: /\b(?:cvc|cvv)2?\b/,
} as const;

/** `(text) => plain`, as page source: how a name is written before it is read. */
export const PLAIN_WORDS = String.raw`(s) => String(s).slice(0, 200)
  .replace(/([a-z])([A-Z0-9])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
  .toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC")
  .replace(/[\s_\-\[\]().:,/|'’#°]+/g, " ").trim()`;
