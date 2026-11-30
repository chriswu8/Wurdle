#!/usr/bin/env python3
"""
Build 5LetterWordsGuessDefinitions.txt: a definition for every accepted guess
word that is not already in the curated answer file, plus
5LetterWordsGuessMandarinTranslationsWithPinyin.txt: the Mandarin translation
and pinyin for each of those words. Every defined word must also get a Mandarin
line; the build fails (exit 1) and lists any that do not.

The server accepts a guess only if it has a definition (curated or from this
file), so this file IS the guess dictionary beyond the answer words. Words with
no definition in any source are left out, so they are rejected as guesses.

Inputs (download once; none are committed):
  --oewn    Open English WordNet LMF XML (.xml or .xml.gz), CC BY 4.0
            https://github.com/globalwordnet/english-wordnet/releases
  --kaikki  Wiktionary English extract from kaikki.org (.jsonl or .jsonl.gz),
            CC BY-SA 4.0  https://kaikki.org/dictionary/English/
  --enable  ENABLE word list (public domain), one word per line
  --ecdict  ECDICT ecdict.csv (MIT)  https://github.com/skywind3000/ECDICT
  --cedict  CC-CEDICT (.txt or .txt.gz), CC BY-SA 4.0
            https://www.mdbg.net/chinese/dictionary?page=cc-cedict
  --unihan  Unihan.zip (or Unihan_Readings.txt), Unicode License
            https://www.unicode.org/Public/UCD/latest/ucd/Unihan.zip

Candidate guesses = ENABLE 5-letter words + the legacy 5LetterWurds.txt list +
OEWN 5-letter lemmas. Each one is defined from Wiktionary first (it covers
inflections like "games" and function words like "under"), then from OEWN.
Hand-written blocks in tools/guess-definition-overrides.txt win over both.

Mandarin comes from Wiktionary's translation tables first, then ECDICT; an
inflection ("games") is translated through its base word ("game") with a note
（game 的复数）. Pinyin is Wiktionary's romanization where given, otherwise
CC-CEDICT word readings, otherwise each character's most common Unihan
reading. Hand-written lines in tools/guess-mandarin-overrides.txt win.

Usage (stdlib only):
  python tools/build-guess-definitions.py --oewn english-wordnet-2025.xml.gz \
      --kaikki kaikki.org-dictionary-English.jsonl.gz --enable enable1.txt \
      --ecdict ecdict.csv --cedict cedict_1_0_ts_utf-8_mdbg.txt.gz --unihan Unihan.zip
"""
import argparse
import gzip
import json
import re
import sys
import unicodedata
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CURATED_FILE = ROOT / '5LetterWordsWithLearnerDefinitions.txt'
LEGACY_LIST = ROOT / '5LetterWurds.txt'
OUT_FILE = ROOT / '5LetterWordsGuessDefinitions.txt'
# Hand-written entries (same block format as the output) that replace the
# generated one for that word, or add a word no source defines well.
OVERRIDES_FILE = Path(__file__).resolve().parent / 'guess-definition-overrides.txt'
# Mandarin + pinyin for every word in OUT_FILE, same line format as the answer
# words' 5LetterWordsMandarinTranslationsWithPinyin.txt.
ZH_OUT_FILE = ROOT / '5LetterWordsGuessMandarinTranslationsWithPinyin.txt'
# Hand-written Mandarin lines that replace the generated one for that word.
MANDARIN_OVERRIDES_FILE = Path(__file__).resolve().parent / 'guess-mandarin-overrides.txt'

FIVE = re.compile(r'^[a-z]{5}$')
MAX_SENSES = 3          # per word
MAX_SENSES_PER_POS = 2
MAX_EXAMPLES = 3
MAX_EXAMPLE_LEN = 160

# Wiktionary POS -> the server's POS_TOKENS (server.js). None = skip the entry.
KAIKKI_POS = {
    'noun': 'noun', 'verb': 'verb', 'adj': 'adjective', 'adv': 'adverb',
    'prep': 'preposition', 'postp': 'preposition', 'pron': 'pronoun',
    'conj': 'conjunction', 'det': 'determiner', 'article': 'article',
    'intj': 'interjection', 'num': 'number', 'particle': 'particle',
    'contraction': 'contraction', 'phrase': 'phrase', 'prep_phrase': 'phrase',
    'abbrev': 'abbreviation', 'prefix': 'prefix', 'suffix': 'suffix',
}
OEWN_POS = {'n': 'noun', 'v': 'verb', 'a': 'adjective', 's': 'adjective', 'r': 'adverb'}

# Sense tags that push a sense down the list (higher = later). A word whose
# only senses carry these still gets them; they just never crowd out a
# mainstream sense.
TAG_PENALTY = {
    'informal': 1, 'colloquial': 1, 'slang': 1, 'dated': 1, 'rare': 1,
    'regional': 1, 'uncommon': 1, 'historical': 1, 'humorous': 1,
    'in-compounds': 1,
    'obsolete': 2, 'archaic': 2, 'dialectal': 2, 'nonstandard': 2,
    'misspelling': 2, 'proscribed': 2, 'poetic': 2, 'Early': 2,
    'hypercorrect': 2, 'pronunciation-spelling': 2, 'eye-dialect': 2,
    'vulgar': 3, 'offensive': 3, 'derogatory': 3, 'ethnic': 3, 'slur': 3,
}
# Grammar-only qualifiers dropped from a "(...)" gloss prefix; topical and
# register ones ("archaic", "botany") are kept because they help a learner.
GRAMMAR_QUALIFIERS = {
    'countable', 'uncountable', 'transitive', 'intransitive', 'ambitransitive',
    'ergative', 'not comparable', 'comparable', 'usually', 'chiefly',
    'countable and uncountable', 'usually uncountable', 'usually countable',
    'with object', 'without object', 'reflexive', 'attributive',
    'often attributive', 'auxiliary', 'modal', 'plural only',
    'singular only', 'in the plural', 'usually in the plural',
}
INVISIBLE = re.compile('[\u00ad\u200b-\u200f\u202a-\u202e\u2060\ufeff\ufffd]')


def clean(text):
    """One line of plain text: no invisible chars, no newlines, single spaces."""
    text = INVISIBLE.sub('', unicodedata.normalize('NFC', text or ''))
    text = text.replace('\u00a0', ' ')
    return re.sub(r'\s+', ' ', text).strip()


def tidy_gloss(text):
    """Clean a gloss, drop grammar-only qualifiers, capitalize, end with a period."""
    text = clean(text).replace('simple present indicative of', 'present tense of')
    m = re.match(r'^\(([^()]*)\)\s*(.*)$', text)
    if m:
        quals = [q.strip() for q in m.group(1).split(',')]
        quals = [q for q in quals if q and q.lower() not in GRAMMAR_QUALIFIERS]
        rest = m.group(2)
        text = (f'({", ".join(quals)}) ' if quals else '') + rest
    if not text:
        return ''
    # Capitalize the first letter of the actual gloss (after any qualifier).
    m = re.match(r'^(\([^()]*\)\s*)?(.)(.*)$', text)
    if m:
        text = (m.group(1) or '') + m.group(2).upper() + m.group(3)
    if text[-1].isalnum() or text[-1] in ')"\'':
        text += '.'
    return text


# ---------------------------------------------------------------------------
# Sources
# ---------------------------------------------------------------------------

def load_curated():
    """{word: first-sense definition} from the curated answer file."""
    out, word = {}, None
    for line in CURATED_FILE.read_text(encoding='utf-8').splitlines():
        line = line.strip()
        if FIVE.match(line):
            word = line
        elif word and line.startswith('Definition:') and word not in out:
            out[word] = line[len('Definition:'):].strip()
    return out


def load_overrides():
    """{word: block text} from the overrides file (blank-line separated blocks)."""
    if not OVERRIDES_FILE.exists():
        return {}
    text = '\n'.join(l for l in OVERRIDES_FILE.read_text(encoding='utf-8').splitlines()
                     if not l.startswith('#'))
    out = {}
    for block in re.split(r'\n\s*\n', text.strip()):
        lines = [l.strip() for l in block.strip().splitlines() if l.strip()]
        if lines and FIVE.match(lines[0]):
            out[lines[0]] = '\n'.join(lines)
    return out


def load_list(path):
    words = set()
    for line in Path(path).read_text(encoding='utf-8', errors='replace').splitlines():
        w = line.strip().lower()
        if FIVE.match(w):
            words.add(w)
    return words


def open_maybe_gz(path):
    path = str(path)
    if path.endswith('.gz'):
        return gzip.open(path, 'rt', encoding='utf-8')
    return open(path, encoding='utf-8')


def load_oewn(path):
    """Returns (lemmas, forms):
    lemmas: {lowercase lemma (any length): [(pos, definition, [examples]), ...]}
            in OEWN sense order (most frequent first);
    forms:  {5-letter irregular form: [(lemma, pos), ...]} e.g. wrote -> write."""
    entries, forms, synsets = {}, {}, {}
    with open_maybe_gz(path) as f:
        for _, el in ET.iterparse(f, events=('end',)):
            if el.tag == 'LexicalEntry':
                lem = el.find('Lemma')
                w, pos = lem.get('writtenForm'), lem.get('partOfSpeech')
                if re.fullmatch(r'[a-z]+', w or ''):
                    for s in el.findall('Sense'):
                        entries.setdefault(w, []).append((OEWN_POS.get(pos), s.get('synset')))
                    for fm in el.findall('Form'):
                        fw = fm.get('writtenForm') or ''
                        if FIVE.match(fw):
                            forms.setdefault(fw, []).append((w, OEWN_POS.get(pos)))
                el.clear()
            elif el.tag == 'Synset':
                d = el.find('Definition')
                exs = [e.text for e in el.findall('Example') if e.text]
                synsets[el.get('id')] = (d.text if d is not None else '', exs)
                el.clear()
    lemmas = {}
    for w, senses in entries.items():
        for pos, sid in senses:
            if pos and sid in synsets and synsets[sid][0]:
                d, exs = synsets[sid]
                lemmas.setdefault(w, []).append((pos, d, exs))
    return lemmas, forms


def load_kaikki(paths):
    """Returns (entries, zh):
    entries: {5-letter word: [entry, ...]} in Wiktionary page order;
    zh:      {word (any length): [(pos, [(sense, chinese, pinyin, tags), ...]), ...]}
             the Mandarin rows of each entry's translation tables."""
    pre = re.compile(r'"word": "[a-z]{5}"')
    out, zh = {}, {}
    for path in paths:
        with open_maybe_gz(path) as f:
            for line in f:
                has_zh = 'Chinese Mandarin' in line
                if not (has_zh or pre.search(line)):
                    continue
                e = json.loads(line)
                w = e.get('word', '')
                if e.get('lang_code', 'en') != 'en' or not re.fullmatch(r'[a-z]{2,20}', w):
                    continue
                if FIVE.match(w) and e.get('senses'):
                    out.setdefault(w, []).append(e)
                if has_zh:
                    trs = list(e.get('translations', []))
                    for s in e.get('senses', []):
                        trs += s.get('translations', [])
                    rows = [(t.get('sense', ''), t['word'], t.get('roman', ''), t.get('tags', []))
                            for t in trs if t.get('lang') == 'Chinese Mandarin' and t.get('word')]
                    if rows:
                        zh.setdefault(w, []).append((e.get('pos'), rows))
    return out, zh


# ---------------------------------------------------------------------------
# Building one word's senses
# ---------------------------------------------------------------------------

def pick_examples(raw):
    out = []
    for x in raw or []:
        if x.get('type') != 'example':  # skip long, archaic-spelled quotations
            continue
        t = clean(x.get('text'))
        if t and len(t) <= MAX_EXAMPLE_LEN and t not in out:
            out.append(t)
        if len(out) >= MAX_EXAMPLES:
            break
    return out


class Builder:
    def __init__(self, curated, oewn, oewn_forms, kaikki):
        self.curated, self.oewn, self.oewn_forms, self.kaikki = curated, oewn, oewn_forms, kaikki

    def base_definition(self, base, pos):
        """A short definition of an inflection's base word (no recursion)."""
        if base in self.curated:
            return self.curated[base]
        for e in self.kaikki.get(base, []):
            if KAIKKI_POS.get(e.get('pos')) != pos:
                continue
            for s in e.get('senses', []):
                if s.get('form_of') or s.get('alt_of') or not s.get('glosses'):
                    continue
                if any(TAG_PENALTY.get(t, 0) >= 2 for t in s.get('tags', [])):
                    continue
                return tidy_gloss(s['glosses'][-1])
        senses = self.oewn.get(base, [])
        for p, d, _ in senses:
            if p == pos:
                return tidy_gloss(d)
        return tidy_gloss(senses[0][1]) if senses else ''

    def kaikki_senses(self, word):
        cands = []  # (penalty, is_form_of, order, pos, definition, examples)
        order = 0
        for e in self.kaikki.get(word, []):
            pos = KAIKKI_POS.get(e.get('pos'))
            if not pos:
                continue
            for s in e.get('senses', []):
                glosses = s.get('raw_glosses') or s.get('glosses')
                if not glosses:
                    continue
                gloss = tidy_gloss(glosses[-1])
                if not gloss:
                    continue
                tags = s.get('tags', [])
                penalty = max([TAG_PENALTY.get(t, 0) for t in tags] or [0])
                base = clean((s.get('form_of') or s.get('alt_of') or [{}])[0].get('word', '')).lower()
                head = gloss
                # Bare pointer ("Plural of game.") -> append the base's meaning.
                if base and gloss.rstrip('.').lower().endswith(' ' + base):
                    base_def = self.base_definition(base, pos)
                    if base_def:
                        gloss = f'{gloss.rstrip(".")}: {base_def}'
                cands.append((penalty, 1 if base else 0, order, pos, gloss, pick_examples(s.get('examples')),
                              base, head))
                order += 1
        if not cands:
            return []
        by_pos = {}
        for c in cands:
            by_pos.setdefault(c[3], []).append(c)
        # Within a POS, a mainstream sense beats an inflection pointer ("later"
        # adv: "afterward in time" before "comparative of late"), unless that
        # POS is only ever an inflection ("games"). Across POS, keep
        # Wiktionary's page order ("lived": past of live before the adjective).
        groups = []
        for g in by_pos.values():
            plain = any(not c[1] for c in g)
            groups.append(sorted(g, key=lambda c: (c[0], c[1] if plain else 0, c[2])))
        groups.sort(key=lambda g: (g[0][0], min(c[2] for c in g)))

        # Best sense of each POS first, then second-best senses, capped per
        # POS and per word.
        chosen = []
        for rank in range(MAX_SENSES_PER_POS):
            for g in groups:
                if len(chosen) < MAX_SENSES and rank < len(g):
                    chosen.append(g[rank])
        seen, out = set(), []
        rank_of = {id(c): (gi, ci) for gi, g in enumerate(groups) for ci, c in enumerate(g)}
        for c in sorted(chosen, key=lambda c: rank_of[id(c)]):
            if c[4].lower() in seen:
                continue
            seen.add(c[4].lower())
            # base/head are not rendered; the Mandarin step uses them to
            # translate an inflection via its base word.
            out.append({'pos': c[3], 'definition': c[4], 'examples': c[5], 'base': c[6], 'head': c[7]})
        return out

    def oewn_senses(self, word):
        senses = list(self.oewn.get(word, []))
        out, per_pos = [], {}
        for pos, d, exs in senses:
            if per_pos.get(pos, 0) >= MAX_SENSES_PER_POS or len(out) >= MAX_SENSES:
                continue
            per_pos[pos] = per_pos.get(pos, 0) + 1
            ex = [clean(x).strip('"') for x in exs if len(clean(x)) <= MAX_EXAMPLE_LEN][:MAX_EXAMPLES]
            out.append({'pos': pos, 'definition': tidy_gloss(d), 'examples': ex})
        if not out:  # irregular inflection only OEWN knows, e.g. a past tense
            for lemma, pos in self.oewn_forms.get(word, []):
                d = self.base_definition(lemma, pos)
                if d:
                    out.append({'pos': pos, 'definition': f'A form of {lemma}: {d}', 'examples': [],
                                'base': lemma, 'head': f'A form of {lemma}.'})
                    break
        return out

    def senses(self, word):
        return self.kaikki_senses(word) or self.oewn_senses(word)


def render(word, senses):
    lines = [word]
    for s in senses:
        lines += [s['pos'], f'Definition: {s["definition"]}']
        if s['examples']:
            lines.append('Examples:')
            lines += [f'{i}. {x}' for i, x in enumerate(s['examples'], 1)]
    return '\n'.join(lines)


# ---------------------------------------------------------------------------
# Mandarin translation + pinyin for each guess word
# ---------------------------------------------------------------------------
# Output lines match 5LetterWordsMandarinTranslationsWithPinyin.txt:
#   games [名词/动词] 游戏；比赛（game 的复数） (yóu xì; bǐ sài).
# Simplified characters; one tone-marked, space-separated pinyin group per
# Chinese term. An inflection is translated through its base word, with a
# （base 的复数）-style note that has no pinyin of its own.

ZH_POS = {
    'noun': '名词', 'verb': '动词', 'adjective': '形容词', 'adverb': '副词',
    'preposition': '介词', 'pronoun': '代词', 'conjunction': '连词',
    'determiner': '限定词', 'interjection': '感叹词', 'number': '数词',
    'particle': '助词', 'article': '冠词', 'contraction': '缩约词',
    'phrase': '短语', 'abbreviation': '缩写', 'prefix': '前缀', 'suffix': '后缀',
}
ECDICT_POS = {
    'n': 'noun', 'v': 'verb', 'vt': 'verb', 'vi': 'verb', 'aux': 'verb',
    'a': 'adjective', 'adj': 'adjective', 'ad': 'adverb', 'adv': 'adverb',
    'prep': 'preposition', 'pron': 'pronoun', 'conj': 'conjunction',
    'int': 'interjection', 'interj': 'interjection', 'num': 'number',
    'art': 'article', 'abbr': 'abbreviation', 'pl': 'noun',
}
# English inflection gloss -> Chinese note; first match wins.
INFLECTION_NOTES = [
    ('simple past and past participle', '过去式和过去分词'), ('past participle', '过去分词'),
    ('simple past', '过去式'), ('past tense', '过去式'), ('present participle', '现在分词'),
    ('third-person singular', '第三人称单数'), ('plural', '复数'),
    ('comparative', '比较级'), ('superlative', '最高级'),
    ('misspelling', '误拼'), ('obsolete', '古体'), ('archaic', '古体'),
    ('clipping', '缩略'), ('abbreviation', '缩写'), ('short for', '缩写'),
]
TONE_MARKS = {'a': 'āáǎà', 'e': 'ēéěè', 'i': 'īíǐì', 'o': 'ōóǒò', 'u': 'ūúǔù', 'v': 'ǖǘǚǜ'}
HAN = '㐀-䶿一-鿿豈-﫿'
ELLIPSIS = '……'
MAX_ZH_TERMS = 3


def is_han(c):
    return bool(re.match(f'[{HAN}]', c))


def numbered_to_marked(syl):
    """CC-CEDICT 'xia4' -> 'xià', 'lu:4' -> 'lǜ', 'de5' -> 'de'."""
    m = re.fullmatch(r'([a-z:]+?)([1-5])?', syl.lower())
    if not m:
        return None
    s, tone = m.group(1).replace('u:', 'v'), int(m.group(2) or 5)
    if tone != 5:
        if 'a' in s:
            i = s.index('a')
        elif 'e' in s:
            i = s.index('e')
        elif 'ou' in s:
            i = s.index('o')
        else:
            i = max(s.rfind(c) for c in 'iouv')
        if i >= 0:
            s = s[:i] + TONE_MARKS[s[i]][tone - 1] + s[i + 1:]
    return s.replace('v', 'ü')


def toneless(c):
    """'ǚ' -> 'v', 'à' -> 'a': the bare letter, for matching syllables."""
    d = unicodedata.normalize('NFD', c)
    return 'v' if '̈' in d else d[0]


def norm_term(text):
    """A translation as plain simplified Chinese: '遊戲 /游戏' -> '游戏', '在...下' -> '在……下'."""
    t = clean(text)
    if ' /' in t:
        t = t.split(' /')[-1]
    t = re.sub(r'\s+', '', t)
    return re.sub(r'(\.{2,}|…+|⋯+)', ELLIPSIS, t)


# ECDICT placeholders that say what kind of name a word is, not what it means.
ZH_FILLER = {'人名', '地名', '姓氏', '男子名', '女子名', '男名', '女名', '姓', '名'}


def ok_term(t):
    han = sum(1 for c in t if is_han(c))
    return (1 <= han <= 8 and re.fullmatch(f'[{HAN}…]+', t) and t != ELLIPSIS
            and t not in ZH_FILLER)


class Pinyin:
    """Tone-marked pinyin for a Chinese term, from (in order) a Wiktionary
    romanization split into one syllable per character, CC-CEDICT word
    readings (longest match first), or a character's most common Unihan reading."""

    def __init__(self, cedict_path, unihan_path):
        self.words, self.syllables, self.chars = {}, set(), {}
        self.t2s = {}  # traditional word/char -> simplified (from CC-CEDICT)
        with open_maybe_gz(cedict_path) as f:
            for line in f:
                m = re.match(r'^(\S+) (\S+) \[([^\]]+)\] /', line)
                if not m:
                    continue
                trad, simp, py = m.group(1), m.group(2), m.group(3).split()
                if trad != simp and len(trad) == len(simp):
                    self.t2s.setdefault(trad, simp)
                proper = any(s[:1].isupper() for s in py)
                for s in py:
                    base = re.sub(r'\d', '', s.lower()).replace('u:', 'v')
                    if base.isalpha():
                        self.syllables.add(base)
                if simp not in self.words or (self.words[simp][1] and not proper):
                    self.words[simp] = (py, proper)
        text = self._read_unihan(unihan_path)
        for line in text.splitlines():
            parts = line.split('\t')
            if len(parts) == 3 and parts[1] == 'kMandarin':
                self.chars[chr(int(parts[0][2:], 16))] = parts[2].split()[0]

    @staticmethod
    def _read_unihan(path):
        path = str(path)
        if path.endswith('.zip'):
            import zipfile
            with zipfile.ZipFile(path) as z:
                return z.read('Unihan_Readings.txt').decode('utf-8')
        return Path(path).read_text(encoding='utf-8')

    def _split_roman(self, roman, n):
        letters = [c for c in unicodedata.normalize('NFC', roman.lower()) if c.isalpha()]
        bare = ''.join(toneless(c) for c in letters)
        memo = {}

        def go(i, k):  # split bare[i:] into exactly k syllables
            if (i, k) in memo:
                return memo[(i, k)]
            res = None
            if i == len(bare):
                res = () if k == 0 else None
            elif k > 0:
                for j in range(min(len(bare), i + 6), i, -1):
                    if bare[i:j] in self.syllables:
                        rest = go(j, k - 1)
                        if rest is not None:
                            res = ((i, j),) + rest
                            break
            memo[(i, k)] = res
            return res

        spans = go(0, n) if bare else None
        return [''.join(letters[a:b]) for a, b in spans] if spans else None

    def simplified(self, term):
        """Traditional -> simplified, longest CC-CEDICT match first ('撰寫' -> '撰写')."""
        out, i = '', 0
        while i < len(term):
            for size in range(min(8, len(term) - i), 0, -1):
                w = term[i:i + size]
                if w in self.t2s:
                    out += self.t2s[w]
                    break
            else:
                size = 1
                out += term[i]
            i += size
        return out

    # CC-CEDICT words that hijack a particle in longest-match segmentation
    # (下面的 must not become 下 + 面的 "minivan taxi").
    TRAPS = {'面的', '打的', '的的', '的士'}

    def _word(self, w):
        if w in self.TRAPS or w not in self.words or len(self.words[w][0]) != len(w):
            return None
        marked = [numbered_to_marked(s) for s in self.words[w][0]]
        return marked if all(marked) else None

    def _cedict(self, run):
        # A trailing 的/地/得 is the particle "de" (下面的, 慢慢地) unless the
        # whole run is itself a word (目的 mù dì, 土地 tǔ dì).
        if len(run) > 1 and run[-1] in '的地得' and not self._word(run):
            rest = self._cedict(run[:-1])
            return rest + ['de'] if rest is not None else None
        # Backward longest match ("使成为" -> 使 + 成为, not 使成 + 为); a lone
        # character falls back to its most common Unihan reading.
        out, end = [], len(run)
        while end > 0:
            for size in range(min(8, end), 0, -1):
                w = run[end - size:end]
                if size == 1:
                    if w in self.chars:
                        out[:0] = [self.chars[w]]
                        break
                marked = self._word(w)
                if marked:
                    out[:0] = marked
                    break
            else:
                return None
            end -= size
        return out

    def of(self, term, roman=''):
        n = sum(1 for c in term if is_han(c))
        syls = self._split_roman(roman, n) if roman else None
        if syls is None:
            syls = []
            for run in re.findall(f'[{HAN}]+', term):
                got = self._cedict(run)
                if got is None:
                    return None
                syls += got
        out, k = [], 0
        for piece in re.split(f'({ELLIPSIS})', term):
            if piece == ELLIPSIS:
                out.append('...')
                continue
            # Han -> one syllable each; a Latin run (字母H) is read as written.
            for tok in re.findall(f'[{HAN}]|[A-Za-z0-9]+', piece):
                if is_han(tok):
                    out.append(syls[k])
                    k += 1
                else:
                    out.append(tok)
        return ' '.join(out)


def load_ecdict(path):
    """{lowercase word: translation text} from ECDICT's ecdict.csv."""
    import csv
    csv.field_size_limit(10 ** 8)
    out = {}
    with open(path, encoding='utf-8', newline='') as f:
        for row in csv.DictReader(f):
            w, tr = row['word'], (row.get('translation') or '').strip()
            if tr and re.fullmatch(r'[A-Za-z]{2,20}', w):
                out.setdefault(w, tr)  # exact case; lowercase lookups first
    return out


def load_mandarin_overrides():
    """{word: text} — text is either a full line body '[名词] 中文 (pin yin).'
    or just '中文1；中文2（note）', whose POS and pinyin the builder fills in."""
    out = {}
    if MANDARIN_OVERRIDES_FILE.exists():
        for line in MANDARIN_OVERRIDES_FILE.read_text(encoding='utf-8').splitlines():
            m = re.match(r'^([a-z]{5})\s+(\S.*)$', line.strip())
            if m and not line.startswith('#'):
                out[m.group(1)] = m.group(2).strip()
    return out


def round_robin(groups, pinyin, limit=MAX_ZH_TERMS):
    """First term of each group in order, then second terms, ... (deduped,
    skipping terms with no pinyin). groups: [[(term, roman), ...], ...]."""
    picked, seen = [], set()
    for rank in range(max((len(g) for g in groups), default=0)):
        for g in groups:
            if len(picked) >= limit:
                return picked
            if rank < len(g) and g[rank][0] not in seen:
                py = pinyin.of(*g[rank])
                if py:
                    seen.add(g[rank][0])
                    picked.append((g[rank][0], py))
    return picked


class Mandarin:
    def __init__(self, zh, ecdict, pinyin):
        self.zh, self.ecdict, self.pinyin = zh, ecdict, pinyin

    def _order(self, pos, pos_order):
        return pos_order.index(pos) if pos in pos_order else len(pos_order)

    def _filter(self, items, pos_of, pos_order, strict):
        """Sort by the English POS order; with strict, keep only those POS
        when any match (an inflection's base: "isles" wants isle the noun)."""
        items = sorted(items, key=lambda x: self._order(pos_of(x), pos_order))
        if strict:
            same = [x for x in items if pos_of(x) in pos_order]
            items = same or items
        return items

    def wiktionary_terms(self, word, pos_order, strict=False):
        entries = self._filter(self.zh.get(word, []), lambda e: KAIKKI_POS.get(e[0]), pos_order, strict)
        groups, index = [], {}
        for pos, rows in entries:
            for sense, chinese, roman, tags in rows:
                if 'Traditional-Chinese' in tags:
                    continue
                t = self.pinyin.simplified(norm_term(chinese))
                if not ok_term(t):
                    continue
                key = (pos, sense)
                if key not in index:
                    index[key] = len(groups)
                    groups.append([])
                groups[index[key]].append((t, roman))
        return round_robin(groups, self.pinyin)

    def ecdict_terms(self, word, pos_order, strict=False):
        text = self.ecdict.get(word)
        if not text:
            return []
        main, web = [], []
        for line in (l.strip() for l in text.split('\\n')):
            if not line:
                continue
            if line.startswith('[网络]'):
                web.append((None, line[4:]))
                continue
            m = re.match(r'^([a-z]+)\.\s*(.*)$', line)
            main.append((ECDICT_POS.get(m.group(1)), m.group(2)) if m else (None, line))
        lines = self._filter(main or web, lambda pl: pl[0], pos_order, strict)
        groups = []
        for _, body in lines:
            body = re.sub(r'[(（\[【<〈][^)）\]】>〉]*[)）\]】>〉]', '', body)
            groups.append([(t, '') for t in map(norm_term, re.split(r'[,，;；、]', body)) if ok_term(t)])
        return round_robin(groups, self.pinyin)

    def terms(self, word, pos_order, strict=False):
        # ECDICT first: a learner dictionary whose lines follow the POS order
        # of the English entry; Wiktionary's translation tables fill the gaps.
        return (self.ecdict_terms(word, pos_order, strict)
                or self.wiktionary_terms(word, pos_order, strict))

    @staticmethod
    def note(head, base):
        h = (head or '').lower()
        for key, zh in INFLECTION_NOTES:
            if key in h:
                return f'（{base} 的{zh}）'
        return f'（{base} 的变体）'

    @staticmethod
    def zh_pos(senses):
        pos_order = list(dict.fromkeys(s['pos'] for s in senses))
        return '/'.join(ZH_POS.get(p, '名词') for p in pos_order[:3])

    def from_override(self, word, text, senses):
        """A hand-written line; fills in the POS and pinyin when left out.
        Returns None if a term's pinyin cannot be worked out."""
        if re.fullmatch(r'\[[^\]]+\] .+ \(.+\)\.?', text):
            return f'{word} {text.rstrip(".")}.'
        m = re.match(r'^(?:\[([^\]]+)\]\s*)?(.*?)(（[^（）]*）)?$', text)
        zh_pos, body, note = m.group(1) or self.zh_pos(senses), m.group(2), m.group(3) or ''
        terms = [t.strip() for t in body.split('；') if t.strip()]
        pys = [self.pinyin.of(norm_term(t)) for t in terms]
        if not terms or not all(pys):
            return None
        return f'{word} [{zh_pos}] {"；".join(terms)}{note} ({"; ".join(pys)}).'

    def line(self, word, senses):
        pos_order = list(dict.fromkeys(s['pos'] for s in senses))
        zh_pos = self.zh_pos(senses)
        first = senses[0]
        terms, note = [], ''

        def via_base(s):
            got = self.terms(s['base'], [s['pos']], strict=True)
            return (got, self.note(s.get('head'), s['base'])) if got else ([], '')

        if first.get('base'):  # an inflection first: "games" -> game
            terms, note = via_base(first)
        if not terms:
            terms = self.terms(word, pos_order)
        if not terms:
            for s in senses[1:]:
                if s.get('base'):
                    terms, note = via_base(s)
                    if terms:
                        break
        if not terms:
            terms = self.ecdict_terms(word.capitalize(), pos_order)
        if not terms:
            return None
        zh = '；'.join(t for t, _ in terms) + note
        py = '; '.join(p for _, p in terms)
        return f'{word} [{zh_pos}] {zh} ({py}).'


HEADER = """\
# Definitions for accepted guess words that are not answer words.
# The answer words (and their learner definitions) live in
# 5LetterWordsWithLearnerDefinitions.txt; every word here is a valid guess but is
# never picked as an answer. A guess with no definition anywhere is rejected.
# Generated by tools/build-guess-definitions.py; do not edit by hand.
#
# Word list: ENABLE (public domain), the earlier 5LetterWurds.txt list, and
# Open English WordNet lemmas.
# Definitions and examples: Wiktionary (https://en.wiktionary.org), extracted by
# wiktextract / kaikki.org, licensed CC BY-SA 4.0; falling back to Open English
# WordNet 2025 (https://en-word.net), licensed CC BY 4.0.
# This file is therefore distributed under CC BY-SA 4.0
# (https://creativecommons.org/licenses/by-sa/4.0/).
"""


ZH_HEADER = """\
# Mandarin translations + pinyin for the accepted guess words in
# 5LetterWordsGuessDefinitions.txt (same format as the answer words'
# 5LetterWordsMandarinTranslationsWithPinyin.txt):
#   word [中文词性] 中文1；中文2 (pin yin1; pin yin2).
# Inflections are translated through their base word with a note such as
# （game 的复数）. Generated by tools/build-guess-definitions.py; do not edit by
# hand (put fixes in tools/guess-mandarin-overrides.txt).
#
# Sources: Wiktionary translation tables via kaikki.org (CC BY-SA 4.0); ECDICT
# (https://github.com/skywind3000/ECDICT, MIT License, Copyright (c) 2025 Linwei;
# full license text at https://github.com/skywind3000/ECDICT/blob/master/LICENSE);
# pinyin from those, CC-CEDICT
# (https://cc-cedict.org, CC BY-SA 4.0) and the Unicode Unihan database
# (Unicode License). Distributed under CC BY-SA 4.0.
"""


def senses_from_block(block):
    """POS list of a hand-written definition block, for its Mandarin line."""
    lines = block.split('\n')
    return [{'pos': lines[i]} for i in range(1, len(lines) - 1)
            if lines[i + 1].startswith('Definition:')] or [{'pos': 'noun'}]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--oewn', required=True)
    ap.add_argument('--kaikki', required=True, nargs='+')
    ap.add_argument('--enable', required=True)
    ap.add_argument('--ecdict', required=True)
    ap.add_argument('--cedict', required=True)
    ap.add_argument('--unihan', required=True)
    ap.add_argument('--out', default=str(OUT_FILE))
    ap.add_argument('--zh-out', default=str(ZH_OUT_FILE))
    ap.add_argument('--report', help='also write the dropped (undefinable) words here')
    args = ap.parse_args()

    curated = load_curated()
    print(f'curated answer words: {len(curated)}', file=sys.stderr)
    oewn, oewn_forms = load_oewn(args.oewn)
    kaikki, kaikki_zh = load_kaikki(args.kaikki)
    print(f'OEWN lemmas: {len(oewn)}; Wiktionary 5-letter words: {len(kaikki)}; '
          f'with Mandarin: {len(kaikki_zh)}', file=sys.stderr)
    mandarin = Mandarin(kaikki_zh, load_ecdict(args.ecdict), Pinyin(args.cedict, args.unihan))
    zh_overrides = load_mandarin_overrides()

    legacy = load_list(LEGACY_LIST)
    enable = load_list(args.enable)
    oewn5 = {w for w in oewn if FIVE.match(w)}
    overrides = {w: blk for w, blk in load_overrides().items() if w not in curated}
    candidates = (legacy | enable | oewn5 | set(overrides)) - set(curated)

    b = Builder(curated, oewn, oewn_forms, kaikki)
    blocks, dropped, zh_lines, no_zh = [], [], [], []
    for w in sorted(candidates):
        if w in overrides:
            blocks.append(overrides[w])
            senses = senses_from_block(overrides[w])
        else:
            senses = b.senses(w)
            if not senses:
                dropped.append(w)
                continue
            blocks.append(render(w, senses))
        # Every defined guess word also needs its Mandarin + pinyin line.
        if w in zh_overrides:
            line = mandarin.from_override(w, zh_overrides[w], senses)
        else:
            line = mandarin.line(w, senses)
        if line:
            zh_lines.append(line)
        else:
            no_zh.append(w)

    Path(args.out).write_text(HEADER + '\n' + '\n\n'.join(blocks) + '\n', encoding='utf-8', newline='\n')
    print(f'wrote {len(blocks)} guess definitions to {args.out}; '
          f'dropped {len(dropped)} undefinable words', file=sys.stderr)
    Path(args.zh_out).write_text(ZH_HEADER + '\n' + '\n'.join(zh_lines) + '\n', encoding='utf-8', newline='\n')
    print(f'wrote {len(zh_lines)} Mandarin lines to {args.zh_out}', file=sys.stderr)
    if args.report:
        Path(args.report).write_text('\n'.join(dropped) + '\n', encoding='utf-8')
    if no_zh:
        print(f'ERROR: {len(no_zh)} guess words have a definition but no Mandarin translation; '
              f'add a line for each to {MANDARIN_OVERRIDES_FILE.name}:\n' + ' '.join(no_zh),
              file=sys.stderr)
        sys.exit(1)


if __name__ == '__main__':
    main()
