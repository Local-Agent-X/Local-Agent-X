# Languages

What Agent X can do in which language. You can chat in any language your chosen
model speaks. This page is about the parts that are Agent X's own: its memory,
its safety checks, its voice and its interface.

In short: the chat and the memory rules work in any language. The interface
and the spoken replies are in English. Some checks still read only English:
most of them then ask you, and the ones that do not are listed below. No native speaker
has tested the other languages yet.

## Works in any language

| What | How |
|---|---|
| Your own words in memory | A memory counts as your statement only when it is the text you wrote, compared letter by letter in every script. |
| Protection of what you told the agent | The same rule: your quote is found in what you typed or said, whatever the script. |
| Corrections | A fact in another language is dropped as "already saved" only when it is the same text, so a corrected value is kept. |
| Names of things you make | Quick apps, calendar plans, project folders and exported chats keep names in other scripts apart. |
| Buttons the app cannot read | On a page that takes card payment, and for a personal agent on any page, a button in a language the app cannot read asks you first. |
| Audio and video files | A recording's language is detected and it is transcribed in that language. |

## Spoken yes, no and stop

English, and closed lists for eleven more languages: Spanish, French, German,
Portuguese, Italian, Russian, Chinese, Japanese, Korean, Arabic and Hindi. The
lists are in `src/drive-mode/spoken-answers.ts`.

Only the whole answer counts, and a word that can mean something else is asked
about again: a bare "ja", "si" or "sim" is not a yes, "ja, bitte" is.

The speech model has to understand the language first, so today this helps
mostly in the European ones.

## Talking to it

| Speech model | Languages |
|---|---|
| Parakeet v3, the local model used once it has downloaded | 25 European languages |
| The small model bundled with the desktop app, used until then | English |
| The Python voice server and the cloud speech services | Set to English |

Spoken replies use English voices. With some of the local voices, letters
outside the English alphabet are left out of what is read aloud.

## English first

| What | In another language |
|---|---|
| Menus, settings and approval cards | Shown in English. |
| A typed "yes" to a command that cannot be undone | Does not run it. You get an approval card. |
| "Don't edit anything", "don't run anything" | The app itself enforces these only in English. Otherwise the model has to follow your message; when the app tells the agent to run or write something, it also tells it to respect what you ruled out. |
| Noticing that you corrected the agent | The words that signal a correction are English. |
| A request worded as a question ("Can you send the mail?") | The app may take it for a question only and refuse the work. A message wholly in another script, or opened with "¿", is carried out with a note to the agent; "Kannst du die Mail schicken?" can still be refused. Say it as an instruction. |
| Names of people and places | A name in another script gets no entry of its own in memory, so facts about it are not linked together. |
| Finding a saved procedure by what you wrote | Matches on Latin letters only. |
| A loop of nearly the same reply | Caught in English; may be missed in other scripts. |

## Chinese, Japanese and Thai

These are written without spaces between words, and Agent X does not split them
into words yet. Search and comparison work on longer runs of text, so memory
search finds less, and a quote can match part of a word.

## Memory search

Keyword search reads every script. Search by meaning depends on the embedding
model you use, and the default, `mxbai-embed-large`, was made mainly for
English. The simple fallback used when no embedding model is available reads
only unaccented Latin letters and digits.

## For contributors

Split prose into words with `splitWords` in `src/memory/text-utils.ts`, never
with an a-z pattern. `src/memory/prose-split-registry.test.ts` fails when a new
file does, and its `TO_FOLD` list names the places that still read only Latin
letters. When one of them is fixed, update this page.
