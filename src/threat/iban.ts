/** Whether a string shaped like an IBAN is one. The shape alone (two letters,
 *  two digits, a run of letters and digits) also fits an id in a web address;
 *  the country, its exact length and the check digits tell them apart. */

/** Each country's IBAN length, from the SWIFT IBAN registry. */
const IBAN_LENGTHS: ReadonlyMap<string, number> = new Map(
  ("AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27 BR29 BY28 CH21 CR22 CY28 CZ24 DE22 DJ27 DK18 DO28 " +
    "EE20 EG29 ES24 FI18 FK18 FO18 FR27 GB22 GE22 GI23 GL18 GR27 GT28 HN28 HR21 HU28 IE22 IL23 IQ23 IS26 " +
    "IT27 JO30 KW30 KZ20 LB28 LC32 LI21 LT20 LU20 LV21 LY25 MC27 MD24 ME22 MK19 MN20 MR27 MT31 MU30 NI28 " +
    "NL18 NO15 OM23 PK24 PL28 PS29 PT25 QA29 RO24 RS22 RU33 SA24 SC31 SD18 SE24 SI19 SK24 SM27 SO23 ST25 " +
    "SV28 TL23 TN24 TR26 UA29 VA22 VG24 XK20 YE30").split(" ").map((e) => [e.slice(0, 2), Number(e.slice(2))]),
);

/** `candidate` may be written in groups, and a word after it may have been
 *  picked up as one more: only the groups that make up the length are read. */
export function ibanValid(candidate: string): boolean {
  const length = IBAN_LENGTHS.get(candidate.slice(0, 2));
  if (!length) return false;
  let iban = "";
  for (const group of candidate.split(/[ -]/)) {
    if (iban.length < length) iban += group;
  }
  return iban.length === length && mod97(iban.slice(4) + iban.slice(0, 4)) === 1;
}

/** ISO 7064 mod 97-10, letters read as 10 to 35. */
function mod97(text: string): number {
  let rest = 0;
  for (const ch of text) {
    const value = parseInt(ch, 36);
    rest = (rest * (value > 9 ? 100 : 10) + value) % 97;
  }
  return rest;
}
