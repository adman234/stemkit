"""Lyrics timed to the singing.

Takes lyrics found on LRCLIB (lines with times, or plain text) and the
song's vocals stem, and works out when each word is sung: wav2vec2 (base,
960 h of LibriSpeech, Apache 2.0, English letters) hears letters frame by
frame, and a CTC forced alignment finds the best path through those frames
that spells the lyrics in order.

Synced lyrics are first checked for a constant shift against the singing (a
music video with an intro the album doesn't have, or times made against
another release) by aligning the whole text at once; the shift found is
applied, then every line is aligned inside its own stretch, which keeps one
bad line from dragging the rest. Plain lyrics are aligned across the whole
song, and lines that align poorly are marked rather than all thrown away.

With --whisper, Whisper large-v3 turbo (MIT) is used as well:
  * without --lyrics, it writes the words down from the vocals, any
    language, with word times (marked transcribed: expect mistakes);
  * with lyrics the English model cannot spell (Japanese, Korean, Russian,
    ...) or lines it could not follow, Whisper's own words and times are
    lined up letter by letter against the lyrics, and the lyrics take the
    times of the letters that match.

Lines nothing could follow keep the line's own times with the words spread
evenly, and are marked estimated. Progress is printed as JSON lines like the
other scripts.
"""

import argparse
import copy
import difflib
import json
import os
import re
import sys
import time
import unicodedata
import warnings
import zlib

import numpy as np

warnings.filterwarnings("ignore")

# A container often runs as an arbitrary uid with no /etc/passwd entry (Unraid
# uses 99). transformers and getpass look the running user up by uid, which
# raises "uid not found" and would fail loading. On POSIX, set the usual
# environment and give such a lookup a fallback so it cannot crash.
try:
    import pwd as _pwd
except ImportError:
    _pwd = None  # Windows dev box: no pwd module, getpass uses USERNAME
if _pwd is not None:
    os.environ.setdefault("HOME", os.environ.get("TMPDIR") or "/tmp")
    os.environ.setdefault("USER", "stemkit")
    os.environ.setdefault("LOGNAME", "stemkit")
    _real_getpwuid = _pwd.getpwuid

    def _getpwuid(uid):
        try:
            return _real_getpwuid(uid)
        except KeyError:
            return _pwd.struct_passwd(
                ("stemkit", "x", uid, os.getgid(), "StemKit", os.environ["HOME"], "/bin/sh")
            )

    _pwd.getpwuid = _getpwuid

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

CHECKPOINT = "wav2vec2-base-960h.safetensors"
MODEL_LABEL = "wav2vec2 base 960h"
WHISPER_DIR = "whisper-large-v3-turbo"
WHISPER_LABEL = "Whisper large-v3 turbo"
MAX_TOKENS = 220  # a window of 28 s never holds more
SAMPLE_RATE = 16000
FRAME = 320 / SAMPLE_RATE  # one model frame is 20 ms
CHUNK_SECONDS = 20

# facebook/wav2vec2-base-960h vocab.json
VOCAB = {"<pad>": 0, "<s>": 1, "</s>": 2, "<unk>": 3, "|": 4, "E": 5, "T": 6, "A": 7, "O": 8, "N": 9,
         "I": 10, "H": 11, "S": 12, "R": 13, "D": 14, "L": 15, "U": 16, "M": 17, "W": 18, "C": 19,
         "F": 20, "G": 21, "Y": 22, "P": 23, "B": 24, "V": 25, "K": 26, "'": 27, "X": 28, "J": 29,
         "Q": 30, "Z": 31}
BLANK = 0
SPACE = VOCAB["|"]

# slack around an LRCLIB line's own times: user-made times are often a
# little early or late
SLACK_BEFORE = 0.6
SLACK_AFTER = 0.6
# a line with no next line rings on at most this long
LAST_LINE = 6.0
# below this average log probability per letter the alignment is a guess
MIN_SCORE = -4.5
# a whole-song alignment this bad is not worth keeping at all
MIN_GLOBAL_SCORE = -6.0
# a word stays lit until the next one starts, or this long after its last letter
WORD_TAIL = 0.45
# the longest a single word can run: across a gap the last letter can latch
# onto later audio, so cap it rather than let one word swallow a bridge
WORD_MAX = 2.5
# the whole-song alignment is a trellis of frames x letters; above this many
# cells, frames are pooled two (or more) to one to keep memory in check
MAX_CELLS = 40_000_000
# a shift smaller than this is within the slack and not worth applying
MIN_SHIFT = 0.35
# shifts are only applied when this share of the lines agree on them
SHIFT_AGREE = 0.5
# Whisper-guided timing: a line needs this share of its letters matched
MIN_MATCHED = 0.35


def emit(**kwargs):
    print(json.dumps(kwargs, ensure_ascii=False), flush=True)


def fail(message):
    emit(type="error", message=str(message))
    sys.exit(1)


# ---------- lyrics text ----------

LRC_TIME = re.compile(r"\[(\d+):(\d+(?:[.:]\d+)?)\]")
# word-level times some LRC files carry: <00:12.34>
LRC_WORD_TIME = re.compile(r"<\d+:\d+(?:[.:]\d+)?>")
# lines that name a part of the song rather than being sung: [Chorus], (x2)
SECTION = re.compile(r"^\s*(?:[\[(][^\])]*[\])]\s*)+$")
NOT_SUNG = re.compile(r"^[\s♪♫♬🎵🎶*~.…-]*$")


def sung(line):
    """the line is words to sing, not a section label or a music mark"""
    return bool(line) and not SECTION.match(line) and not NOT_SUNG.match(line)


def parse_lrc(text):
    """[(seconds, line)] from LRC text, in order; a line can carry several
    times. Lines with nothing to sing are kept (empty), since they mark where
    the line before them stops"""
    out = []
    offset = 0.0
    m = re.search(r"\[offset:\s*([+-]?\d+)\]", text, re.I)
    if m:
        # LRC's own offset tag, in ms; positive means the lyrics come sooner
        offset = -int(m.group(1)) / 1000.0
    for raw in text.splitlines():
        times = LRC_TIME.findall(raw)
        if not times:
            continue
        words = LRC_WORD_TIME.sub("", LRC_TIME.sub("", raw)).strip()
        if not sung(words):
            words = ""
        for mm, s in times:
            out.append((max(0.0, int(mm) * 60 + float(s.replace(":", ".")) + offset), words))
    out.sort(key=lambda x: x[0])
    return out


def plain_lines(text):
    return [l.strip() for l in text.splitlines() if sung(l.strip())]


def letters(word):
    """a word as the model's letters: accents dropped, upper case"""
    word = unicodedata.normalize("NFKD", word)
    word = "".join(c for c in word if not unicodedata.combining(c))
    word = word.replace("’", "'").replace("`", "'").upper()
    return "".join(c for c in word if c in VOCAB and len(c) == 1 and c != "|").strip("'")


def spellable(lines):
    """the share of the lyrics' letters the English model can spell"""
    text = unicodedata.normalize("NFKD", " ".join(lines))
    all_letters = [c for c in text if c.isalpha()]
    if not all_letters:
        return 1.0
    return sum(1 for c in all_letters if c.upper() in VOCAB) / len(all_letters)


def tokens_for(words):
    """the model tokens spelling the words, with a word break between each,
    and which token each word starts and ends on"""
    tokens = []
    spans = []
    for w in words:
        spelled = letters(w)
        if not spelled:
            spans.append(None)
            continue
        if tokens:
            tokens.append(SPACE)
        start = len(tokens)
        tokens.extend(VOCAB[c] for c in spelled)
        spans.append((start, len(tokens) - 1))
    return tokens, spans


# ---------- wav2vec2 ----------


def load_model(models_dir, device):
    import torch  # noqa: F401
    from safetensors.torch import load_file
    from transformers import Wav2Vec2Config, Wav2Vec2ForCTC

    config = Wav2Vec2Config(vocab_size=32, pad_token_id=0, bos_token_id=1, eos_token_id=2)
    model = Wav2Vec2ForCTC(config)
    state = load_file(os.path.join(models_dir, CHECKPOINT))
    missing, _ = model.load_state_dict(state, strict=False)
    missing = [k for k in missing if "masked_spec_embed" not in k]
    if missing:
        raise RuntimeError(f"the alignment model is missing weights: {missing[:3]}")
    return model.to(device).eval()


def emissions(model, audio, on_progress):
    """log probabilities of each letter, one row per 20 ms"""
    import torch

    rows = []
    step = CHUNK_SECONDS * SAMPLE_RATE
    total = max(1, len(audio))
    with torch.inference_mode():
        for start in range(0, len(audio), step):
            chunk = audio[start : start + step]
            if len(chunk) < 400:
                break
            # the feature extractor's normalisation
            chunk = (chunk - chunk.mean()) / (chunk.std() + 1e-7)
            x = torch.from_numpy(chunk.astype(np.float32)).unsqueeze(0).to(model.device)
            logits = model(x).logits[0]
            rows.append(torch.log_softmax(logits.float(), dim=-1).cpu().numpy())
            on_progress(min(1.0, (start + step) / total))
    return np.concatenate(rows) if rows else np.zeros((0, 32), np.float32)


# ---------- forced alignment ----------


def force_align(em, tokens):
    """CTC forced alignment: the frame each token is heard on, on the most
    likely path that spells the tokens in order with blanks between and
    around them, and each token's log probability there. (None, None) when
    the stretch is too short to hold them"""
    T, J = len(em), len(tokens)
    if J == 0 or T < J:
        return None, None
    blank = em[:, BLANK]
    tok = em[:, tokens]  # (T, J)
    trellis = np.full((T + 1, J + 1), -np.inf, dtype=np.float32)
    trellis[0, 0] = 0.0
    trellis[1:, 0] = np.cumsum(blank)
    moved = np.zeros((T + 1, J + 1), dtype=bool)
    for t in range(1, T + 1):
        stay = trellis[t - 1, 1:] + blank[t - 1]
        move = trellis[t - 1, :-1] + tok[t - 1]
        better = move > stay
        trellis[t, 1:] = np.where(better, move, stay)
        moved[t, 1:] = better
    if not np.isfinite(trellis[T, J]):
        return None, None
    frames = np.zeros(J, dtype=np.int64)
    t, j = T, J
    while j > 0 and t > 0:
        if moved[t, j]:
            frames[j - 1] = t - 1
            j -= 1
        t -= 1
    return frames, tok[frames, np.arange(J)]


def pooled(em, factor):
    """emissions with every `factor` frames merged into one (log of the mean
    probability), for alignments too long to run at full rate"""
    if factor <= 1:
        return em
    T = len(em) // factor * factor
    p = np.exp(em[:T].reshape(-1, factor, em.shape[1])).mean(axis=1)
    return np.log(p + 1e-12).astype(np.float32)


def spread(words, start, end):
    """words laid evenly over a line, by length"""
    weights = [max(1, len(letters(w)) or len(w)) for w in words]
    total = sum(weights)
    out = []
    t = start
    for w, weight in zip(words, weights):
        d = (end - start) * weight / total
        out.append({"start": round(t, 3), "end": round(t + d, 3), "text": w})
        t += d
    return out


def finish_words(out, line_end):
    """a word stays lit until the next one, within reason"""
    for i, w in enumerate(out):
        nxt = out[i + 1]["start"] if i + 1 < len(out) else line_end
        w["end"] = round(max(w["end"], min(nxt, w["end"] + WORD_TAIL)), 3)
        w["start"] = round(w["start"], 3)
    return out


def fill_gaps(words, times, line_start):
    """words with no time of their own (numbers, symbols, unmatched) sit
    between their neighbours"""
    out = []
    for i, (w, tm) in enumerate(zip(words, times)):
        if tm is None:
            prev = next((times[k][1] for k in range(i - 1, -1, -1) if times[k]), None)
            nxt = next((times[k][0] for k in range(i + 1, len(times)) if times[k]), None)
            s = prev if prev is not None else (nxt if nxt is not None else line_start)
            e = nxt if nxt is not None else s + 0.3
            tm = (s, max(s + 0.05, e))
        out.append({"start": tm[0], "end": tm[1], "text": w})
    return out


def place_words(words, spans, frames, offset, line_end, frame=FRAME):
    """word times from the frames their letters were heard on"""
    times = []
    for span in spans:
        if span is None:
            times.append(None)
        else:
            a, b = span
            s = offset + frames[a] * frame
            e = offset + (frames[b] + 1) * frame
            times.append((s, min(e, s + WORD_MAX)))
    return finish_words(fill_gaps(words, times, offset), line_end)


def align_all(em, line_texts):
    """one alignment of every line across the whole song. Returns, per line,
    (start, end, words placed, score) or None for a line with nothing the
    model can spell; None overall when the song is too short or the
    alignment is hopeless"""
    all_words, owner = [], []
    for n, line in enumerate(line_texts):
        for w in line.split():
            all_words.append(w)
            owner.append(n)
    tokens, spans = tokens_for(all_words)
    if not tokens:
        return None
    factor = max(1, int(np.ceil(len(em) * len(tokens) / MAX_CELLS)))
    e = pooled(em, factor)
    frames, probs = force_align(e, tokens)
    if frames is None or float(np.mean(probs)) < MIN_GLOBAL_SCORE:
        return None
    frame = FRAME * factor
    placed = place_words(all_words, spans, frames, 0.0, len(e) * frame, frame)
    out = []
    for n in range(len(line_texts)):
        idx = [i for i, o in enumerate(owner) if o == n]
        toks = [k for i in idx if spans[i] for k in range(spans[i][0], spans[i][1] + 1)]
        if not toks:
            out.append(None)
            continue
        ws = [placed[i] for i in idx]
        out.append((ws[0]["start"], ws[-1]["end"], ws, float(np.mean(probs[toks]))))
    return out


def estimate_shift(em, timed):
    """a constant shift between the LRC times and the singing, in seconds, or
    0.0 when there is none or the lines don't agree on one. Found by aligning
    all the lyrics across the whole song (which needs no times) and comparing
    where each line lands with where the LRC put it"""
    texts = [t for _, t in timed if t]
    starts = [s for s, t in timed if t]
    if len(texts) < 4 or not len(em):
        return 0.0
    placed = align_all(em, texts)
    if placed is None:
        return 0.0
    diffs = np.array([p[0] - s for p, s in zip(placed, starts) if p and p[3] >= MIN_SCORE])
    if len(diffs) < max(3, len(texts) // 4):
        return 0.0
    shift = float(np.median(diffs))
    agree = float(np.mean(np.abs(diffs - shift) <= 1.0))
    if abs(shift) < MIN_SHIFT or agree < SHIFT_AGREE:
        return 0.0
    return round(shift, 2)


def align_synced(em, timed, duration, on_progress):
    """lines LRCLIB timed: each aligned within its own stretch"""
    lines = []
    for i, (start, text) in enumerate(timed):
        if not text:
            continue
        nxt = next((t for t, _ in timed[i + 1 :]), None)
        end = min(nxt if nxt is not None else start + LAST_LINE, duration or 1e9)
        end = max(end, start + 0.3)
        words = text.split()
        tokens, spans = tokens_for(words)
        lo = max(0, int((start - SLACK_BEFORE) / FRAME))
        hi = min(len(em), int((end + SLACK_AFTER) / FRAME))
        frames, probs = force_align(em[lo:hi], tokens) if len(em) else (None, None)
        if frames is not None and float(np.mean(probs)) >= MIN_SCORE:
            placed = place_words(words, spans, frames, lo * FRAME, end + SLACK_AFTER)
            line = {"start": placed[0]["start"], "end": round(max(placed[-1]["end"], placed[0]["start"]), 3),
                    "text": text, "words": placed}
        else:
            line = {"start": round(start, 3), "end": round(end, 3), "text": text,
                    "words": spread(words, start, end), "estimated": True}
        lines.append(line)
        on_progress((i + 1) / len(timed))
    return lines


def align_plain(em, raw):
    """plain lyrics: one alignment across the whole song. Lines the model
    followed poorly keep their times but are marked estimated"""
    placed = align_all(em, raw)
    if placed is None:
        return None
    lines = []
    for n, line in enumerate(raw):
        p = placed[n]
        if p is None:
            lines.append({"text": line, "words": []})
            continue
        start, end, ws, score = p
        out = {"start": start, "end": end, "text": line, "words": ws}
        if score < MIN_SCORE:
            out["estimated"] = True
        lines.append(out)
    # lines with nothing spellable sit between their neighbours
    for n, line in enumerate(lines):
        if "start" in line:
            continue
        prev = next((lines[k]["end"] for k in range(n - 1, -1, -1) if "end" in lines[k]), None)
        nxt = next((lines[k]["start"] for k in range(n + 1, len(lines)) if "start" in lines[k]), None)
        if prev is None or nxt is None or nxt <= prev:
            continue
        line.update(start=prev, end=nxt, words=spread(line["text"].split(), prev, nxt), estimated=True)
    if not any(not l.get("estimated") and l.get("words") for l in lines):
        return None
    return lines


# ---------- Whisper ----------


def voiced_windows(audio, sr=SAMPLE_RATE, max_len=28.0):
    """stretches of the vocals stem with singing in them, packed into windows
    Whisper can take (up to 30 s), cut at quiet points. [(start, end)] in s"""
    hop = int(0.05 * sr)
    if len(audio) < hop:
        return []
    n = len(audio) // hop
    rms = np.sqrt(np.mean(audio[: n * hop].reshape(n, hop) ** 2, axis=1) + 1e-12)
    db = 20 * np.log10(rms)
    floor = max(-50.0, float(np.percentile(db, 95)) - 35.0)
    voiced = db > floor
    # runs of voiced frames, joined across short breaths
    regions = []
    start = None
    for i, v in enumerate(voiced):
        if v and start is None:
            start = i
        elif not v and start is not None:
            regions.append([start, i])
            start = None
    if start is not None:
        regions.append([start, n])
    merged = []
    for r in regions:
        if merged and (r[0] - merged[-1][1]) * 0.05 < 0.8:
            merged[-1][1] = r[1]
        else:
            merged.append(r)
    # drop clicks: a voiced stretch shorter than a quarter second
    merged = [r for r in merged if (r[1] - r[0]) * 0.05 >= 0.25]
    frames_max = int(max_len / 0.05)
    # split stretches longer than a window at their quietest point
    split = []
    for a, b in merged:
        while b - a > frames_max:
            lo = a + frames_max // 2
            cut = lo + int(np.argmin(db[lo : a + frames_max]))
            split.append([a, cut])
            a = cut
        split.append([a, b])
    windows = []
    for a, b in split:
        if windows and b - windows[-1][0] <= frames_max:
            windows[-1][1] = b
        else:
            windows.append([a, b])
    pad = 0.2
    total = len(audio) / sr
    return [(max(0.0, a * 0.05 - pad), min(total, b * 0.05 + pad)) for a, b in windows]


def repetitive(text):
    """Whisper's failure mode on music: the same few words over and over"""
    raw = text.encode("utf-8")
    return len(raw) > 40 and len(raw) / max(1, len(zlib.compress(raw))) > 2.6


CJK = re.compile(r"[぀-ヿ㐀-䶿一-鿿가-힯豈-﫿]")


# what Whisper writes for humming, breaths and silence: subtitles' sign-offs
STOCK = {"thank you", "thank you very much", "thank you so much", "thanks for watching", "thank you for watching",
         "thanks", "you", "bye", "bye bye", "please subscribe", "subtitles by the amara org community",
         "ご視聴ありがとうございました", "ありがとうございました", "시청해주셔서 감사합니다", "谢谢观看", "感谢观看"}


def made_up(text, seconds):
    """a stock phrase that is all Whisper heard in a long stretch"""
    plain = " ".join(re.sub(r"[^\w\s]", " ", text.lower()).split())
    return seconds >= 4.0 and plain in STOCK


def free_ram():
    """bytes a Linux box or container can still give out; None elsewhere
    (Windows and macOS have swap to fall back on)"""
    def number(path):
        try:
            with open(path) as f:
                return int(f.read())
        except (OSError, ValueError):  # no such file, or "max"
            return None

    try:
        with open("/proc/meminfo") as f:
            free = next(int(l.split()[1]) * 1024 for l in f if l.startswith("MemAvailable"))
    except (OSError, StopIteration):
        return None
    limit, used = number("/sys/fs/cgroup/memory.max"), number("/sys/fs/cgroup/memory.current")
    return min(free, limit - used) if limit is not None and used is not None else free


def token_starts(att):
    """when each token was sung, from the decoder's cross-attention
    [heads, tokens, frames]: the path through it that only moves forward
    (the method of OpenAI's whisper/timing.py). One frame number per token"""
    att = np.asarray(att, np.float32)
    att = (att - att.mean(axis=1, keepdims=True)) / (att.std(axis=1, keepdims=True) + 1e-8)
    att = np.pad(att, ((0, 0), (0, 0), (3, 3)), mode="edge")
    att = np.median(np.lib.stride_tricks.sliding_window_view(att, 7, axis=-1), axis=-1)
    cost = (-att.mean(axis=0)).tolist()
    n, m = len(cost), len(cost[0])
    inf = float("inf")
    prev = [0.0] + [inf] * m
    steps = []
    for row in cost:
        cur = [inf] * (m + 1)
        step = bytearray(m + 1)
        for j in range(1, m + 1):
            diagonal, down, right = prev[j - 1], prev[j], cur[j - 1]
            if diagonal <= down and diagonal <= right:
                best = diagonal
            elif down <= right:
                best, step[j] = down, 1
            else:
                best, step[j] = right, 2
            cur[j] = row[j - 1] + best
        prev = cur
        steps.append(step)
    starts = [0] * n
    i, j = n, m
    while i > 0 and j > 0:
        starts[i - 1] = j - 1
        step = steps[i - 1][j]
        if step != 2:
            i -= 1
        if step != 1:
            j -= 1
    return starts


class Whisper:
    def __init__(self, models_dir, device, dtype=None):
        import torch
        from transformers import WhisperForConditionalGeneration, WhisperProcessor

        path = os.path.join(models_dir, WHISPER_DIR)
        self.torch = torch
        self.device = device
        if dtype is None and device == "cuda":
            dtype = torch.float16
        elif dtype is None:
            # float32 peaks at 3.5 GB; bfloat16 needs 2 GB but is several
            # times slower on most CPUs, so only where memory is short
            ram = free_ram()
            dtype = torch.bfloat16 if ram is not None and ram < 4.2e9 else torch.float32
        self.dtype = dtype
        self.processor = WhisperProcessor.from_pretrained(path)
        self.model = self._load(path, WhisperForConditionalGeneration).to(device, self.dtype).eval()
        # word times come from the decoder's attention, which only the eager code
        # returns; the encoder keeps the faster kind
        eager = copy.deepcopy(self.model.config)
        eager._attn_implementation = "eager"
        for module in self.model.get_decoder().modules():
            if hasattr(module, "config"):
                module.config = eager
        self.tok = self.processor.tokenizer
        self.lang_ids = {v: k.strip("<|>") for k, v in self.model.generation_config.lang_to_id.items()}

    def _load(self, path, cls):
        """the model, built empty on the meta device and given the file's
        tensors as they are, so loading needs one copy of the weights in RAM
        (from_pretrained wants the accelerate package for that)"""
        torch = self.torch
        from transformers import GenerationConfig, WhisperConfig

        try:
            from safetensors.torch import load_file

            config = WhisperConfig.from_pretrained(path)
            with torch.device("meta"):
                model = cls(config)
            state = load_file(os.path.join(path, "model.safetensors"))
            model.load_state_dict(state, strict=False, assign=True)
            del state
            model.tie_weights()
            if any(t.is_meta for t in list(model.parameters()) + list(model.buffers())):
                raise RuntimeError("weights missing from the file")
            model.generation_config = GenerationConfig.from_pretrained(path)
            return model
        except Exception:  # noqa: BLE001
            return cls.from_pretrained(path, torch_dtype=self.dtype)

    def _decode(self, chunk, language):
        """(tokens, start times, language) for a window, always taking the
        likeliest token. Not generate(): its token times keep the encoder's
        attentions, gigabytes nobody reads, and fail in transformers 4.45"""
        torch = self.torch
        from transformers.cache_utils import DynamicCache, EncoderDecoderCache

        model, gc = self.model, self.model.generation_config
        feats = self.processor(chunk, sampling_rate=SAMPLE_RATE, return_tensors="pt").input_features
        frames = max(1, min(1500, len(chunk) // 320))  # 50 a second
        sot, eot = gc.decoder_start_token_id, self.tok.eos_token_id
        tokens, rows = [], []
        with torch.inference_mode():
            enc = (model.get_encoder()(feats.to(self.device, self.dtype), return_dict=True).last_hidden_state,)

            def run(ids, **kwargs):
                ids = torch.tensor([ids], device=self.device)
                return model(encoder_outputs=enc, decoder_input_ids=ids, return_dict=True, **kwargs)

            if f"<|{language}|>" not in gc.lang_to_id:
                ids = sorted(self.lang_ids)
                language = self.lang_ids[ids[int(run([sot], use_cache=False).logits[0, -1, ids].argmax())]]
            feed = [sot, gc.lang_to_id[f"<|{language}|>"], gc.task_to_id["transcribe"], gc.no_timestamps_token_id]
            cache = EncoderDecoderCache(DynamicCache(), DynamicCache())
            never = [t for t in (gc.suppress_tokens or []) if t != eot]
            for step in range(MAX_TOKENS):
                out = run(feed, past_key_values=cache, use_cache=True, output_attentions=True)
                cache = out.past_key_values
                # the last row of attention is the one that picked this token
                rows.append(
                    torch.stack([out.cross_attentions[l][0, h, -1, :frames] for l, h in gc.alignment_heads])
                    .float().cpu().numpy()
                )
                logits = out.logits[0, -1].float()
                logits[never] = -float("inf")
                logits[eot + 1 :] = -float("inf")  # languages, tasks, timestamps
                if step == 0:
                    logits[gc.begin_suppress_tokens or []] = -float("inf")
                token = int(logits.argmax())
                if token == eot:
                    break
                tokens.append(token)
                feed = [token]
        if not tokens:
            return [], [], language
        starts = token_starts(np.stack(rows, axis=1))
        return tokens, [f * 0.02 for f in starts[: len(tokens)]], language

    def words(self, chunk, offset, language=None):
        """the words sung in a window, with times, and the language heard"""
        tokens, starts, heard = self._decode(chunk, language)
        pieces = list(zip(tokens, starts))
        text = self.tok.decode([t for t, _ in pieces]).strip()
        dur = len(chunk) / SAMPLE_RATE
        if not text or repetitive(text) or made_up(text, dur):
            return [], heard
        out = []
        cur, cur_start = [], None

        def flush(end):
            nonlocal cur, cur_start
            if cur:
                word = self.tok.decode(cur).strip()
                if word:
                    out.append({"start": offset + cur_start, "end": offset + end, "text": word})
            cur, cur_start = [], None

        for i, (t, s) in enumerate(pieces):
            s = min(max(0.0, float(s)), dur)
            piece = self.tok.convert_ids_to_tokens(t) or ""
            # a new word: a leading space (byte-level "Ġ"), or a whole
            # character of a script written without spaces
            starts_word = piece.startswith("Ġ") or piece.startswith(" ")
            if cur and (starts_word or CJK.search(self.tok.decode(cur) or "")):
                flush(s)
            if cur_start is None:
                cur_start = s
            cur.append(t)
        flush(min(dur, (pieces[-1][1] if pieces else 0) + 0.4))
        if out:
            # the first word is given the silence before it as well
            out[0]["start"] = max(out[0]["start"], out[0]["end"] - 0.6)
        for w in out:
            w["end"] = max(w["end"], w["start"] + 0.08)
        return out, heard

    def transcribe(self, audio, on_progress, language=None):
        """every word sung in the vocals, with times, and the language"""
        windows = voiced_windows(audio)
        words = []
        langs = {}
        heard_to = 0.0
        for n, (a, b) in enumerate(windows):
            chunk = audio[int(a * SAMPLE_RATE) : int(b * SAMPLE_RATE)]
            if len(chunk) < SAMPLE_RATE // 2:
                continue
            ws, heard = self.words(chunk, a, language)
            if heard:
                langs[heard] = langs.get(heard, 0) + len(ws)
                # settle on the language once a few windows agree, so a
                # mumbled line isn't heard as another language
                if language is None and sum(langs.values()) >= 25:
                    language = max(langs, key=langs.get)
            words.extend(without_repeat(words, ws, heard_to))
            heard_to = b
            on_progress((n + 1) / max(1, len(windows)))
        lang = language or (max(langs, key=langs.get) if langs else None)
        return words, lang


def without_repeat(words, more, heard_to):
    """the next window's words, less a first word the last window already
    heard: windows share a moment where they meet, up to heard_to"""
    if words and more and more[0]["start"] < heard_to:
        if "".join(map(fold, more[0]["text"])) == "".join(map(fold, words[-1]["text"])):
            return more[1:]
    return more


def transcript_lines(words):
    """Whisper's words broken into lines at pauses, sentence ends, and the
    capitals it starts a sung line with"""
    lines = []
    cur = []
    capital = [w["text"][:1].isupper() and not re.match(r"I\b", w["text"]) for w in words]
    # German capitalizes nouns, and some windows come out in title case
    if sum(capital) > 0.35 * len(words):
        capital = [False] * len(words)
    for i, w in enumerate(words):
        cur.append(w)
        nxt = words[i + 1] if i + 1 < len(words) else None
        gap = (nxt["start"] - w["end"]) if nxt else 99
        chars = sum(len(x["text"]) for x in cur)
        cjk = bool(CJK.search(w["text"]))
        long_enough = len(cur) >= (14 if cjk else 4)
        if (
            gap > 0.7
            or (nxt and len(cur) >= 3 and capital[i + 1])
            or (long_enough and re.search(r"[.!?。！？]$", w["text"]))
            or len(cur) >= (24 if cjk else 10)
            or chars > 60
        ):
            joiner = "" if cjk else " "
            text = joiner.join(x["text"] for x in cur).strip()
            lines.append({"start": round(cur[0]["start"], 3), "end": round(cur[-1]["end"], 3), "text": text,
                          "words": [{"start": round(x["start"], 3), "end": round(x["end"], 3), "text": x["text"]}
                                    for x in cur]})
            cur = []
    for line in lines:
        finish_words(line["words"], line["end"] + WORD_TAIL)
    return lines


def fold(c):
    """a character as compared between lyrics and transcript"""
    c = unicodedata.normalize("NFKC", c).lower()
    c = unicodedata.normalize("NFKD", c)
    return "".join(x for x in c if x.isalnum())


def guided_times(line_words, heard):
    """times for the lyrics' words from Whisper's words, by lining the two
    up letter by letter. line_words: [[word, ...] per line]; heard: Whisper's
    words with times. Returns, per line, ([(start, end) or None per word],
    share of the line's letters matched)"""
    # the transcript as letters, each with the time it is sung at
    b_chars, b_times = [], []
    for w in heard:
        folded = "".join(fold(c) for c in w["text"])
        if not folded:
            continue
        step = (w["end"] - w["start"]) / len(folded)
        for k, c in enumerate(folded):
            b_chars.append(c)
            b_times.append(w["start"] + (k + 0.5) * step)
    # the lyrics as letters, each knowing its line and word
    a_chars, a_owner = [], []
    for li, words in enumerate(line_words):
        for wi, w in enumerate(words):
            for c in w:
                for f in fold(c):
                    a_chars.append(f)
                    a_owner.append((li, wi))
    hit = [None] * len(a_chars)
    if a_chars and b_chars:
        sm = difflib.SequenceMatcher(None, a_chars, b_chars, autojunk=False)
        for blk in sm.get_matching_blocks():
            for k in range(blk.size):
                hit[blk.a + k] = b_times[blk.b + k]
    per_word = {}
    per_line_total = [0] * len(line_words)
    per_line_hit = [0] * len(line_words)
    for (li, wi), t in zip(a_owner, hit):
        per_line_total[li] += 1
        if t is not None:
            per_line_hit[li] += 1
            per_word.setdefault((li, wi), []).append(t)
    out = []
    for li, words in enumerate(line_words):
        times = []
        for wi in range(len(words)):
            ts = per_word.get((li, wi))
            times.append((min(ts) - 0.05, max(ts) + 0.1) if ts else None)
        share = per_line_hit[li] / per_line_total[li] if per_line_total[li] else 0.0
        out.append((times, share))
    return out


def apply_guided(lines, heard, only_estimated):
    """re-times lines from Whisper's words where enough of each line was
    heard. With only_estimated, lines wav2vec2 already timed are left alone"""
    todo = [i for i, l in enumerate(lines) if l.get("words") or l.get("text")]
    if only_estimated:
        todo = [i for i in todo if lines[i].get("estimated") or not lines[i].get("words")]
    if not todo or not heard:
        return 0
    words = [lines[i]["text"].split() for i in todo]
    # words of a script written without spaces: one per character, so the
    # highlight can move through the line
    words = [[c for w in ws for c in (list(w) if CJK.search(w) else [w])] for ws in words]
    guided = guided_times(words, heard)
    fixed = 0
    for i, ws, (times, share) in zip(todo, words, guided):
        if share < MIN_MATCHED or not any(times):
            continue
        # a time far outside the line's own stretch is a match in the wrong place
        line = lines[i]
        if "start" in line:
            lo, hi = line["start"] - 8.0, line.get("end", line["start"]) + 8.0
            times = [t if t and lo <= t[0] <= hi else None for t in times]
            if not any(times):
                continue
        first = next(t for t in times if t)
        placed = finish_words(fill_gaps(ws, times, first[0]), max(t[1] for t in times if t) + WORD_TAIL)
        # keep the words in order: a later word never starts before an earlier one
        for k in range(1, len(placed)):
            if placed[k]["start"] < placed[k - 1]["start"]:
                placed[k]["start"] = placed[k - 1]["start"]
                placed[k]["end"] = max(placed[k]["end"], placed[k]["start"] + 0.05)
        line.update(start=placed[0]["start"], end=placed[-1]["end"], words=placed)
        line.pop("estimated", None)
        fixed += 1
    return fixed


# ---------- main ----------


def read_vocals(path):
    import torch
    import torchaudio

    from wavio import read_any

    audio, sr = read_any(path)
    mono = audio.mean(axis=0).astype(np.float32)
    return torchaudio.functional.resample(torch.from_numpy(mono), sr, SAMPLE_RATE).numpy()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--lyrics", default="", help="the LRCLIB record, as JSON; without it, transcribe")
    parser.add_argument("--vocals", default="", help="the vocals stem; without it, line times only")
    parser.add_argument("--out", required=True)
    parser.add_argument("--ckpt-dir", required=True)
    parser.add_argument("--device", default="cpu")
    parser.add_argument("--duration", type=float, default=0.0)
    parser.add_argument("--whisper", action="store_true", help="Whisper is downloaded: use it where it helps")
    args = parser.parse_args()

    started = time.time()
    record = {}
    if args.lyrics:
        with open(args.lyrics, encoding="utf-8") as f:
            record = json.load(f)
    synced = (record.get("syncedLyrics") or "").strip()
    plain = (record.get("plainLyrics") or "").strip()
    timed = parse_lrc(synced) if synced else []
    raw = plain_lines(plain) if plain else [t for _, t in timed if t]
    duration = args.duration or float(record.get("duration") or 0)
    transcribe_only = not args.lyrics

    if transcribe_only and not (args.vocals and args.whisper):
        fail("No lyrics to show: none were found and the vocals cannot be transcribed")

    device = "cpu"
    mono = None
    if args.vocals:
        try:
            import torch

            device = args.device if args.device == "cpu" or torch.cuda.is_available() else "cpu"
            mono = read_vocals(args.vocals)
            duration = duration or len(mono) / SAMPLE_RATE
        except Exception as err:  # noqa: BLE001
            emit(type="progress", stage="separate", pct=0, message=f"Could not read the vocals: {err}")
            mono = None

    # Whisper: for a transcription, or for lyrics the English model can't spell
    heard, language = [], None
    use_whisper = args.whisper and mono is not None and (transcribe_only or spellable(raw) < 0.67)
    whisper = None
    whisper_error = None
    if args.whisper and mono is not None:
        try:
            if use_whisper:
                emit(type="progress", stage="separate", pct=2, message="Loading the transcription model")
                whisper = Whisper(args.ckpt_dir, device)
                emit(type="progress", stage="separate", pct=5, message="Writing down the words from the vocals")
                heard, language = whisper.transcribe(
                    mono, lambda frac: emit(type="progress", stage="separate", pct=5 + int(frac * 60))
                )
        except Exception as err:  # noqa: BLE001
            emit(type="progress", stage="separate", pct=65, message=f"Transcription skipped: {err}")
            whisper_error = str(err) or type(err).__name__
            heard = []
        # Whisper is the bigger of the two models: let it go before wav2vec2
        # loads, so a small box holds one at a time
        whisper = None
        free_memory()

    if transcribe_only:
        if whisper_error:
            fail(f"Transcription failed: {whisper_error}")
        if not heard:
            fail("No words could be heard in the vocals")
        lines = transcript_lines(heard)
        result = {
            "source": "Transcribed",
            "instrumental": False,
            "synced": False,
            "aligned": True,
            "transcribed": True,
            "language": language,
            "lines": lines,
            "model": WHISPER_LABEL,
        }
        write(args.out, result)
        emit(type="done", lines=len(lines), estimated=0, seconds=round(time.time() - started, 1), device=device)
        return

    # wav2vec2 for everything it can spell
    em = np.zeros((0, 32), np.float32)
    model = None
    if mono is not None and (timed or raw) and spellable(raw) >= 0.34:
        emit(type="progress", stage="separate", pct=66 if heard else 0, message="Listening to the vocals")
        try:
            model = load_model(args.ckpt_dir, device)
            base = 66 if heard else 0
            em = emissions(model, mono,
                           lambda frac: emit(type="progress", stage="separate", pct=base + int(frac * (85 - base))))
        except Exception as err:  # noqa: BLE001
            # line times from LRCLIB still work without the model
            emit(type="progress", stage="separate", pct=85, message=f"Word timing skipped: {err}")
            em = np.zeros((0, 32), np.float32)

    emit(type="progress", stage="separate", pct=88, message="Lining up the words")
    lines = None
    shift = 0.0
    if timed:
        if len(em):
            shift = estimate_shift(em, timed)
        elif heard:
            shift = shift_from_heard(timed, heard)
        if shift:
            timed = [(max(0.0, t + shift), text) for t, text in timed]
        lines = align_synced(em, timed, duration, lambda frac: None)
    elif raw and len(em):
        lines = align_plain(em, raw)
    if lines is None:
        # plain lyrics the model could not follow: shown, untimed unless
        # Whisper can place them below
        lines = [{"text": l, "words": []} for l in raw]

    # second opinion from Whisper on whatever wav2vec2 could not follow
    guided = 0
    if args.whisper and mono is not None:
        weak = [l for l in lines if l.get("estimated") or not l.get("words")]
        if weak and not heard and len(weak) >= max(2, len(lines) // 5):
            try:
                emit(type="progress", stage="separate", pct=90, message="Listening again for the lines that were missed")
                model = None  # wav2vec2 is done: make room
                free_memory()
                whisper = Whisper(args.ckpt_dir, device)
                heard, language = whisper.transcribe(
                    mono, lambda frac: emit(type="progress", stage="separate", pct=90 + int(frac * 8))
                )
            except Exception as err:  # noqa: BLE001
                emit(type="progress", stage="separate", pct=98, message=f"Second listen skipped: {err}")
            whisper = None
            free_memory()
        if heard:
            guided = apply_guided(lines, heard, only_estimated=bool(len(em)))

    timed_words = any(not l.get("estimated") and l.get("words") for l in lines)
    models = []
    if len(em):
        models.append(MODEL_LABEL)
    if guided:
        models.append(WHISPER_LABEL)
    result = {
        "source": "LRCLIB",
        "id": record.get("id"),
        "artist": record.get("artistName"),
        "track": record.get("trackName"),
        "album": record.get("albumName"),
        "instrumental": bool(record.get("instrumental")),
        "synced": bool(timed),
        "aligned": bool(timed_words and models),
        "lines": lines,
        "model": " + ".join(models) or None,
        "language": language,
    }
    if shift:
        result["offset"] = shift
    write(args.out, result)
    estimated = sum(1 for l in lines if l.get("estimated"))
    emit(type="done", lines=len(lines), estimated=estimated, shift=shift, guided=guided,
         seconds=round(time.time() - started, 1), device=device)


def free_memory():
    """gives back the memory of models no longer referenced"""
    import gc

    gc.collect()
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:  # noqa: BLE001
        pass


def shift_from_heard(timed, heard):
    """the LRC shift from Whisper's words, for lyrics wav2vec2 can't spell"""
    texts = [t for _, t in timed if t]
    starts = [s for s, t in timed if t]
    if len(texts) < 4:
        return 0.0
    words = [[c for w in t.split() for c in (list(w) if CJK.search(w) else [w])] for t in texts]
    diffs = []
    for (times, share), s in zip(guided_times(words, heard), starts):
        first = next((t for t in times if t), None)
        if first and share >= 0.5:
            diffs.append(first[0] - s)
    if len(diffs) < max(3, len(texts) // 4):
        return 0.0
    diffs = np.array(diffs)
    shift = float(np.median(diffs))
    if abs(shift) < MIN_SHIFT or float(np.mean(np.abs(diffs - shift) <= 1.5)) < SHIFT_AGREE:
        return 0.0
    return round(shift, 2)


def write(path, result):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, separators=(",", ":"))


if __name__ == "__main__":
    main()
