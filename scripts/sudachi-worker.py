#!/usr/bin/env python3
"""
Persistent JSON-lines morphological analysis worker backed by official SudachiPy
(WorksApplications/sudachi.rs).

Reads newline-delimited JSON commands from stdin and writes one JSON line per
request to stdout:
  {"id": 1, "op": "analyze", "text": "..."}
  {"id": 2, "op": "mode_a",  "text": "..."}

All character offsets returned by `mode_a` are UTF-16 code-unit offsets so they
align 1:1 with JavaScript string indices even across astral characters.
`analyze` returns `foldedSurface` per token so TypeScript's `foldVariants`
origin map places every token in exact UTF-16 coordinates on the original text.
"""

import json
import re
import sys
import unicodedata
from sudachipy import dictionary, tokenizer

sys.stdin.reconfigure(encoding="utf-8")
sys.stdout.reconfigure(encoding="utf-8")

TOK = dictionary.Dictionary(dict="core").tokenizer()
MODE_A = tokenizer.Tokenizer.SplitMode.A
MODE_C = tokenizer.Tokenizer.SplitMode.C

SYMBOLIC_RE = re.compile(r"^[^\w\s]+$", re.UNICODE)

SKIP_POS1 = {"助詞", "助動詞", "補助記号", "記号", "空白", "接尾辞", "接頭辞"}
FORMAL_NOUNS = {
    "の", "ん", "こと", "もの", "よう", "はず", "わけ", "ため",
    "つもり", "せい", "まま", "ほう", "うち", "とき", "ところ", "たび",
}
GRAMMAR_HELPERS = {
    "いる", "ある", "おく", "みる", "いく", "くる", "しまう",
    "ちゃう", "じゃう", "てる", "でる", "とく", "どく",
    "あげる", "くれる", "もらう",
}
COLLOQUIAL_MAP = {
    "ちゃう": "～ちゃう（～てしまう 的口語：不小心…／…完了）",
    "じゃう": "～じゃう（～でしまう 的口語：不小心…／…完了）",
    "てる": "～てる（～ている 的口語縮約：正在…／維持…狀態）",
    "でる": "～でる（～でいる 的口語縮約：正在…／維持…狀態）",
    "とく": "～とく（～ておく 的口語縮約：事先做好…）",
    "どく": "～どく（～でおく 的口語縮約：事先做好…）",
    "なきゃ": "～なきゃ（～なければ 的口語縮約：必須…）",
    "なくちゃ": "～なくちゃ（～なくては 的口語縮約：必須…）",
}

LEMMA_READING_CACHE: dict[str, str] = {}


def is_symbolic(text: str) -> bool:
    for ch in text:
        cat = unicodedata.category(ch)
        if cat[0] in ("L", "N") or ch.isspace():
            return False
    return len(text) > 0


def read_lemma(lemma: str, surface: str, reading: str) -> str:
    # UniDic/Sudachi defaults bare 私 to formal ワタクシ; in modern prose
    # un-rubied 私 is overwhelmingly わたし.
    if lemma == "私":
        return "ワタシ"
    if surface == lemma:
        return reading
    cached = LEMMA_READING_CACHE.get(lemma)
    if cached is not None:
        return cached
    if len(LEMMA_READING_CACHE) >= 50000:
        LEMMA_READING_CACHE.clear()
    parts = TOK.tokenize(lemma, MODE_C)
    joined = "".join(p.reading_form() for p in parts if p.reading_form() != "*")
    LEMMA_READING_CACHE[lemma] = joined
    return joined


def map_unidic_to_ipadic(pos_tuple, lemma: str, surface: str, prev_item, next_item):
    """
    Projects Sudachi's 6-tuple UniDic POS onto IPADIC-compatible coarse `pos`
    and 5 detail/conjugation fields so downstream consumers (sentence
    segmentation, JMdict POS narrowing, and つつじ's connectID table) work
    uniformly without losing Sudachi's finer segmentation and normalization.
    """
    p1, p2, p3, p4, ctype, cform = pos_tuple

    if surface.isspace() or p1 == "空白":
        return "記号", ("空白", "*", "*", "*", "*")

    if p1 in ("補助記号", "記号") or is_symbolic(surface):
        d1 = "句点" if surface in ("。", "．") else ("読点" if surface in ("、", "，") else "一般")
        return "記号", (d1, "*", "*", "*", "*")

    # Passive/potential/causative auxiliaries are 動詞,接尾,一段 in IPADIC
    if p1 == "助動詞" and (
        ctype in ("助動詞-レル", "助動詞-ラレル", "助動詞-セル", "助動詞-サセル")
        or lemma in ("れる", "られる", "せる", "させる")
    ):
        ip_cform = "基本形" if (cform.startswith("終止形") or cform.startswith("連体形")) else (
            "未然ウ接続" if cform.startswith("意志推量形") else (
                "連用形" if cform.startswith("連用形") else (
                    "未然形" if cform.startswith("未然形") else (
                        "仮定形" if cform.startswith("仮定形") else (
                            "命令ｅ" if cform.startswith("命令形") else cform
                        )
                    )
                )
            )
        )
        return "動詞", ("接尾", "*", "*", "一段", ip_cform)

    if p1 == "助動詞" and ctype == "助動詞-ヌ":
        if surface == "ん":
            return "助動詞", ("*", "*", "*", "不変化型", "基本形")
        if surface == "ず":
            return "助動詞", ("*", "*", "*", "特殊・ヌ", "連用ニ接続")
        return "助動詞", ("*", "*", "*", "特殊・ヌ", "基本形" if cform.startswith(("終止形", "連体形")) else cform)

    if p1 == "助動詞" and ctype == "文語助動詞-ベシ":
        return "助動詞", ("*", "*", "*", "文語・ベシ", "体言接続" if cform.startswith("連体形") else "基本形")

    if p1 == "助動詞" and lemma == "う" and ctype == "不変化型":
        return "助動詞", ("*", "*", "*", "不変化型", "基本形")

    # Map conjugation type
    ip_ctype = "*"
    if ctype != "*":
        if ctype.startswith("上一段") or ctype.startswith("下一段"):
            ip_ctype = "一段"
        elif ctype.startswith("五段-カ行"):
            ip_ctype = "五段・カ行促音便ユク" if lemma in ("行く", "ゆく", "いく") else "五段・カ行イ音便"
        elif ctype.startswith("五段-ガ行"):
            ip_ctype = "五段・ガ行"
        elif ctype.startswith("五段-サ行"):
            ip_ctype = "五段・サ行"
        elif ctype.startswith("五段-タ行"):
            ip_ctype = "五段・タ行"
        elif ctype.startswith("五段-ナ行"):
            ip_ctype = "五段・ナ行"
        elif ctype.startswith("五段-バ行"):
            ip_ctype = "五段・バ行"
        elif ctype.startswith("五段-マ行"):
            ip_ctype = "五段・マ行"
        elif ctype.startswith("五段-ラ行"):
            ip_ctype = "五段・ラ行"
        elif ctype.startswith("五段-ワア行"):
            ip_ctype = "五段・ワ行促音便"
        elif ctype.startswith("サ行変格"):
            ip_ctype = "サ変・スル"
        elif ctype.startswith("カ行変格"):
            ip_ctype = "カ変・クル"
        elif ctype.startswith("形容詞"):
            ip_ctype = "形容詞・イ段" if lemma in ("欲しい", "ほしい") else "形容詞・アウオ段"
        elif ctype.startswith("助動詞-ダ"):
            ip_ctype = "特殊・ダ"
        elif ctype.startswith("助動詞-デス"):
            ip_ctype = "特殊・デス"
        elif ctype.startswith("助動詞-タ"):
            ip_ctype = "特殊・タ"
        elif ctype.startswith("助動詞-ナイ"):
            ip_ctype = "特殊・ナイ"
        elif ctype.startswith("助動詞-マス"):
            ip_ctype = "特殊・マス"
        elif ctype.startswith("助動詞-タイ"):
            ip_ctype = "特殊・タイ"
        else:
            ip_ctype = ctype

    # Map conjugation form
    ip_cform = "*"
    if cform != "*":
        if ctype.startswith("助動詞-ダ") and cform.startswith("連体形"):
            ip_cform = "体言接続"
        elif cform.startswith("終止形") or cform.startswith("連体形"):
            ip_cform = "基本形"
        elif (
            cform.startswith("連用形-促音便")
            or cform.startswith("連用形-撥音便")
            or cform.startswith("連用形-イ音便")
        ):
            ip_cform = "連用タ接続"
        elif p1 == "形容詞" and cform.startswith("連用形"):
            ip_cform = "連用タ接続" if surface.endswith("かっ") else "連用テ接続"
        elif cform.startswith("連用形-ニ"):
            ip_cform = "連用ニ接続"
        elif cform.startswith("連用形-ゴザイ"):
            ip_cform = "連用ゴザイ接続"
        elif cform.startswith("連用形"):
            ip_cform = "連用形"
        elif cform.startswith("未然形"):
            ip_cform = "未然形"
        elif cform.startswith("意志推量形"):
            ip_cform = "未然形" if ctype.startswith(("助動詞-ダ", "助動詞-デス")) else "未然ウ接続"
        elif cform.startswith("仮定形"):
            ip_cform = "仮定形"
        elif cform.startswith("命令形"):
            ip_cform = "命令ｅ"
        elif cform.startswith("語幹"):
            ip_cform = "ガル接続"
        else:
            ip_cform = cform

    prev_is_te_or_renyou = False
    if prev_item is not None:
        pp1, pp2, _, _, _, pcform = prev_item["pos_tuple"]
        if (pp1 == "助詞" and pp2 == "接続助詞" and prev_item["surface"] in ("て", "で")) or (
            pp1 in ("動詞", "形容詞", "助動詞") and pcform.startswith("連用形")
        ):
            prev_is_te_or_renyou = True

    if p1 == "動詞":
        d1 = "非自立" if (p2 == "非自立可能" and prev_is_te_or_renyou) else "自立"
        return "動詞", (d1, "*", "*", ip_ctype, ip_cform)

    if p1 == "形容詞":
        if lemma == "ない" and prev_item is not None:
            pp1, _, _, _, _, pcform = prev_item["pos_tuple"]
            if pp1 in ("動詞", "助動詞") and pcform.startswith("未然形"):
                return "助動詞", ("*", "*", "*", "特殊・ナイ", ip_cform)
        d1 = "非自立" if (p2 == "非自立可能" and prev_is_te_or_renyou) else "自立"
        return "形容詞", (d1, "*", "*", ip_ctype, ip_cform)

    if p1 == "形状詞":
        d1 = "助動詞語幹" if p2 == "助動詞語幹" else "形容動詞語幹"
        return "名詞", (d1, "*", "*", "*", "*")

    if p1 == "代名詞":
        return "名詞", ("代名詞", "一般", "*", "*", "*")

    if p1 == "名詞":
        if p2 == "固有名詞":
            d2 = p3 if p3 != "*" else "一般"
            d3 = p4 if p4 != "*" else "*"
            return "名詞", ("固有名詞", d2, d3, "*", "*")
        if p2 == "数詞":
            return "名詞", ("数", "*", "*", "*", "*")
        if p2 == "助動詞語幹":
            return "名詞", ("非自立", "助動詞語幹", "*", "*", "*")
        if lemma in FORMAL_NOUNS:
            d2 = "副詞可能" if p3 == "副詞可能" else "一般"
            return "名詞", ("非自立", d2, "*", "*", "*")
        if p3 == "サ変可能":
            return "名詞", ("サ変接続", "*", "*", "*", "*")
        if p3 == "副詞可能":
            return "名詞", ("副詞可能", "*", "*", "*", "*")
        if p3 == "形状詞可能":
            return "名詞", ("形容動詞語幹", "*", "*", "*", "*")
        return "名詞", ("一般", "*", "*", "*", "*")

    if p1 == "接尾辞":
        if p2 == "動詞的":
            return "動詞", ("接尾", "*", "*", ip_ctype, ip_cform)
        if p2 == "形容詞的":
            return "形容詞", ("接尾", "*", "*", ip_ctype, ip_cform)
        if p2 == "形状詞的":
            return "名詞", ("接尾", "形容動詞語幹", "*", "*", "*")
        d2 = "助数詞" if p3 == "助数詞" else ("サ変接続" if p3 == "サ変可能" else "一般")
        return "名詞", ("接尾", d2, "*", "*", "*")

    if p1 == "接頭辞":
        return "接頭詞", ("名詞接続", "*", "*", "*", "*")

    if p1 == "助詞":
        if p2 == "準体助詞":
            return "名詞", ("非自立", "一般", "*", "*", "*")
        if lemma == "きり" and prev_item is not None and prev_item["pos_tuple"][0] in ("助動詞", "動詞"):
            return "名詞", ("非自立", "副詞可能", "*", "*", "*")
        if lemma == "か" and p2 in ("終助詞", "副助詞", "並立助詞"):
            return "助詞", ("副助詞／並立助詞／終助詞", "*", "*", "*", "*")
        if p2 == "格助詞":
            if lemma == "の":
                return "助詞", ("連体化", "*", "*", "*", "*")
            if lemma in ("と", "って") and next_item is not None:
                np1 = next_item["pos_tuple"][0]
                if np1 in ("動詞", "形容詞", "副詞", "助詞", "補助記号", "記号"):
                    return "助詞", ("格助詞", "引用", "*", "*", "*")
            return "助詞", ("格助詞", "一般", "*", "*", "*")
        return "助詞", (p2 if p2 != "*" else "一般", "*", "*", "*", "*")

    if p1 == "助動詞":
        return "助動詞", ("*", "*", "*", ip_ctype, ip_cform)

    if p1 in ("副詞", "連体詞", "接続詞", "感動詞"):
        return p1, ("一般" if p2 == "*" else p2, "*", "*", "*", "*")

    return p1, (p2, p3, p4, ip_ctype, ip_cform)


def is_functional_compound(raw_items, i: int) -> bool:
    item = raw_items[i]
    prev_s = raw_items[i - 1]["surface"] if i > 0 else ""
    next_s = raw_items[i + 1]["surface"] if i + 1 < len(raw_items) else ""
    lemma = item["lemma"]
    if prev_s == "に" and lemma == "つく" and next_s in ("て", "ても", "ては"):
        return True
    if prev_s == "に" and lemma == "よる":
        return True
    if prev_s == "に" and lemma in ("とる", "たいする", "おける", "かんする", "わたる", "つれる"):
        return True
    if prev_s == "と" and lemma == "する" and next_s == "て":
        return True
    return False


def compute_is_content(raw_items, i: int) -> bool:
    item = raw_items[i]
    p1, p2, p3, _, _, _ = item["pos_tuple"]
    if p1 in SKIP_POS1 or item["surface"].isspace() or is_symbolic(item["surface"]):
        return False
    if p1 == "名詞" and p2 == "数詞":
        return False
    if p1 == "名詞" and p2 == "固有名詞" and p3 == "人名":
        return False
    if p1 in ("名詞", "形状詞") and item["lemma"] in FORMAL_NOUNS:
        return False
    if is_functional_compound(raw_items, i):
        return False
    if p1 == "動詞" and p2 == "非自立可能" and i > 0:
        prev = raw_items[i - 1]
        p_pos1, _, _, _, _, p_cform = prev["pos_tuple"]
        if (p_pos1 == "助詞" and prev["surface"] in ("て", "で")) or p_cform.startswith("連用形"):
            if item["lemma"] in GRAMMAR_HELPERS:
                return False
    return True


def analyze_text(folded_text: str):
    if not folded_text:
        return []
    morphemes = TOK.tokenize(folded_text, MODE_C)
    raw_items = []
    for m in morphemes:
        surf = m.surface()
        pos_t = m.part_of_speech()
        # Split multi-character runs of pure symbols/marks (e.g. `!!」`, `〟。`, `！？`)
        # into single characters so quote closers and sentence terminators are never hidden.
        if len(surf) >= 2 and not surf.isspace() and is_symbolic(surf):
            for ch in surf:
                raw_items.append({
                    "surface": ch,
                    "lemma": ch,
                    "norm": ch,
                    "reading": None,
                    "pos_tuple": ("補助記号", "一般", "*", "*", "*", "*"),
                    "oov": m.is_oov(),
                })
            continue

        reading = m.reading_form()
        if reading == "*" or reading == "" or (m.is_oov() and not reading):
            reading = None
        if surf == "私" and m.dictionary_form() == "私":
            reading = "ワタシ"

        lemma = m.dictionary_form() or surf
        norm = m.normalized_form() or lemma
        # Split UniDic volitional `意志推量形` ending in `う` (`守ろう` -> `守ろ` + `う`,
        # `しよう` -> `しよ` + `う`, `だろう` -> `だろ` + `う`) so functional patterns
        # (`～うとする`, `～だろう`) align cleanly on the auxiliary boundary while the
        # stem retains the host verb's lemma and normalizedForm.
        if pos_t[5].startswith("意志推量形") and surf.endswith("う") and len(surf) >= 2:
            stem_reading = reading[:-1] if (reading and reading.endswith("ウ") and len(reading) >= 2) else reading
            raw_items.append({
                "surface": surf[:-1],
                "lemma": lemma,
                "norm": norm,
                "reading": stem_reading,
                "pos_tuple": pos_t,
                "oov": m.is_oov(),
            })
            raw_items.append({
                "surface": "う",
                "lemma": "う",
                "norm": "う",
                "reading": "ウ",
                "pos_tuple": ("助動詞", "*", "*", "*", "不変化型", "終止形-一般"),
                "oov": False,
            })
            continue

        raw_items.append({
            "surface": surf,
            "lemma": lemma,
            "norm": norm,
            "reading": reading,
            "pos_tuple": pos_t,
            "oov": m.is_oov(),
        })

    # Detect colloquial contractions (食べ+ちゃっ, 知っ+てる, 買っ+とく, 行か+なきゃ)
    # and attach the colloquial note onto the preceding content verb/adjective.
    colloquial_notes = [None] * len(raw_items)
    for i, item in enumerate(raw_items):
        note = COLLOQUIAL_MAP.get(item["lemma"])
        if not note:
            continue
        # Walk back 1-2 tokens (skipping intervening て/で if any) to the host predicate
        for back in (i - 1, i - 2):
            if back >= 0 and raw_items[back]["pos_tuple"][0] in ("動詞", "形容詞"):
                colloquial_notes[back] = note
                break

    out = []
    for i, item in enumerate(raw_items):
        prev_item = raw_items[i - 1] if i > 0 else None
        next_item = raw_items[i + 1] if i + 1 < len(raw_items) else None
        ip_pos, (d1, d2, d3, ctype, cform) = map_unidic_to_ipadic(
            item["pos_tuple"], item["lemma"], item["surface"], prev_item, next_item
        )
        lemma_out = (
            "ん"
            if (item["pos_tuple"][4] == "助動詞-ヌ" and item["surface"] == "ん")
            else ("ぬ" if item["pos_tuple"][4] == "助動詞-ヌ" else item["lemma"])
        )
        lemma_r = ""
        if ip_pos != "記号" and item["reading"]:
            lemma_r = read_lemma(lemma_out, item["surface"], item["reading"])

        out.append({
            "foldedSurface": item["surface"],
            "lemma": lemma_out,
            "lemmaReading": lemma_r,
            "reading": None if ip_pos == "記号" else item["reading"],
            "normalizedForm": item["norm"],
            "pos": ip_pos,
            "isContent": compute_is_content(raw_items, i),
            "colloquial": colloquial_notes[i],
            "features": {
                "posDetail1": d1,
                "posDetail2": d2,
                "posDetail3": d3,
                "conjugatedType": ctype,
                "conjugatedForm": cform,
                "wordType": "UNKNOWN" if item["oov"] else "KNOWN",
            },
        })
    return out


def analyze_mode_a(text: str):
    if not text:
        return []
    morphemes = TOK.tokenize(text, MODE_A)
    out = []
    u16_cursor = 0
    for m in morphemes:
        surf = m.surface()
        # Advance UTF-16 cursor cleanly (each BMP char = 1, astral char > 0xFFFF = 2)
        u16_len = sum(2 if ord(ch) > 0xFFFF else 1 for ch in surf)
        pos_t = m.part_of_speech()
        out.append({
            "surface": surf,
            "lemma": m.dictionary_form() or surf,
            "norm": m.normalized_form() or m.dictionary_form() or surf,
            "pos1": pos_t[0],
            "pos2": pos_t[1],
            "conjForm": pos_t[5],
            "charStart": u16_cursor,
            "charEnd": u16_cursor + u16_len,
        })
        u16_cursor += u16_len
    return out


for raw_line in sys.stdin:
    line = raw_line.strip()
    if not line:
        continue
    req_id = None
    try:
        req = json.loads(line)
        req_id = req.get("id")
        op = req.get("op", "analyze")
        text = req.get("text", "")
        if op == "mode_a":
            result = analyze_mode_a(text)
        else:
            result = analyze_text(text)
        sys.stdout.write(json.dumps({"id": req_id, "ok": True, "tokens": result}, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except Exception as exc:
        sys.stdout.write(json.dumps({"id": req_id, "ok": False, "error": str(exc)}, ensure_ascii=False) + "\n")
        sys.stdout.flush()
