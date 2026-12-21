"""
Prompt Optimization & Compression Module

Provides rule-based prompt compression in both English and Turkish
to reduce token usage while preserving intent.
"""

import re
from typing import List, Tuple, Dict, Optional


# ---------------------------------------------------------------------------
# Token estimation
# ---------------------------------------------------------------------------

def estimate_tokens(text: str, lang: str = "auto") -> int:
    """Rough token count.

    For English: 1 token ≈ 0.75 words.
    For Turkish: we use 0.65 words/token because Turkish is
    agglutinative (one word can carry many morphemes).
    """
    if not text:
        return 0

    # Normalize whitespace
    text = re.sub(r"\s+", " ", text).strip()

    # Simple lang detection on the fly
    if lang == "auto":
        # Turkish has these unique chars; if any present → Turkish
        turkish_chars = set("ĞŞİÖÜÇĞşğıöüç")
        if any(ch in text for ch in turkish_chars):
            lang = "tr"
        else:
            lang = "en"

    words = text.split()
    if lang == "tr":
        # Turkish: each "word" may be long; we approximate with 0.65
        return max(1, int(len(words) * 0.65))
    # English (default)
    return max(1, int(len(words) * 0.75))


# ---------------------------------------------------------------------------
# English‑specific helpers
# ---------------------------------------------------------------------------

def _remove_english_fillers(text: str) -> str:
    """Remove common English filler words/phrases."""
    fillers = [
        r"\bactually\s+",
        r"\bbasically\s+",
        r"\bI think\s+",
        r"\bI believe\s+",
        r"\bin my opinion\s+",
        r"\breally\s+",
        r"\n\n+",
    ]
    result = text
    for pattern in fillers:
        result = re.sub(pattern, " ", result, flags=re.IGNORECASE)
    result = re.sub(r"\s+", " ", result).strip()
    return result


def _extract_core_english(text: str) -> str:
    """Try to strip leading \"Can you please… / Please…\" and trailing \"thanks\".)
    """
    text = re.sub(r"^\s*can you\s+\w+\s+please\s+", "", text, flags=re.IGNORECASE)
    text = re.sub(r"^\s*please\s+", "", text, flags=re.IGNORECASE)
    text = re.sub(r"\s+thanks\s+$", "", text, flags=re.IGNORECASE)
    text = re.sub(r"\s*thank[s]?\s*$", "", text, flags=re.IGNORECASE)
    return text.strip()


# ---------------------------------------------------------------------------
# Turkish‑specific helpers
# ---------------------------------------------------------------------------

def _remove_turkish_fillers(text: str) -> str:
    """Remove common Turkish filler words/phrases."""
    fillers = [
        r"\bben\s+i?\s*düşünüyor?um\s+",
        r"\bbasitçe\s+",
        r"\bgerçekten\s+",
        r"\bözellikle\s+",
        r"\btamamen\s+",
        r"\bbaşta\s+",
        r"\bsonuçta\s+",
        r"\bteşekkür\s+ederim\s*",
        r"\bhoş\b\s+",
        r"\n\n+",
    ]
    result = text
    for pattern in fillers:
        result = re.sub(pattern, " ", result, flags=re.IGNORECASE)
    result = re.sub(r"\s+", " ", result).strip()
    return result


def _extract_core_turkish(text: str) -> str:
    """Strip leading \"Lütfen… / Şunu yap\" and trailing \"teşekkürler\".)
    """
    # Remove leading "Lütfen ...", "Şunu yap", etc.
    text = re.sub(r"^\s*lütfen\s+", "", text, flags=re.IGNORECASE)
    text = re.sub(r"^\s*şunu\s+yap\s+", "", text, flags=re.IGNORECASE)
    text = re.sub(r"^\s*bu\s+konuda\s+yap\s+", "", text, flags=re.IGNORECASE)
    # Remove trailing "teşekkür ederim", "teşekkürler"
    text = re.sub(r"\steşekkür\s+ederim\s*$", "", text, flags=re.IGNORECASE)
    text = re.sub(r"\steşekkürler\s*$", "", text, flags=re.IGNORECASE)
    # Remove trailing "çok sağol"
    text = re.sub(r"\s+çok\s+sa\s*?hoş\b\s*$", "", text, flags=re.IGNORECASE)
    return text.strip()


# ---------------------------------------------------------------------------
# Core compression function
# ---------------------------------------------------------------------------

def compress_prompt(
    text: str,
    lang: str = "auto",
    use_model: bool = False,
    model_name: Optional[str] = None,
) -> Tuple[str, int, int, float]:
    """Compress a prompt and return (optimized, orig_toks, opt_toks, savings%).

    Parameters
    ----------
    text : str
        The original prompt.
    lang : str, default "auto"
        "en" for English, "tr" for Turkish, "auto" auto‑detect.
    use_model : bool
        Reserved for model‑assisted compression (not invoked here).
    model_name : Optional[str]
        Model to use if use_model=True.

    Returns
    -------
    Tuple[str, int, int, float]
        (optimized_prompt, original_tokens, optimized_tokens, savings_percent)
    """
    # 1️⃣ Estimate original tokens
    original_tokens = estimate_tokens(text, lang=lang)

    # 2️⃣ Language‑specific preprocessing
    turkish_chars = set("ĞŞİÖÜÇğşıöüç")
    is_turkish = lang == "tr" or (lang == "auto" and any(ch in text for ch in turkish_chars))
    if is_turkish:
        # Turkish path
        compressed = _remove_turkish_fillers(text)
        compressed = _extract_core_turkish(compressed)
        # Tekrarlanan nezaket/ifade kelimeleri (örn. "lütfen lütfen lütfen")
        compressed = re.sub(r"(?:\blütfen\s+){2,}", " ", compressed, flags=re.IGNORECASE)
        compressed = re.sub(r"(?:\bteşekkür(?:ler| ederim)\s+){2,}", " ", compressed, flags=re.IGNORECASE)
        # Additionally, remove any English fillers that may have leaked in
        compressed = _remove_english_fillers(compressed)
    else:
        # English path (default)
        compressed = _remove_english_fillers(text)
        compressed = _extract_core_english(compressed)
        # Tekrarlanan "please/thanks" gibi filler'lar
        compressed = re.sub(r"(?:\b(?:please|thanks|thank you)\s+){2,}", " ", compressed, flags=re.IGNORECASE)
        # Optionally also run Turkish removal if mixed text
        # (simple heuristic: if still contains Turkish chars, try tr‑path)
        if any(ch in compressed for ch in turkish_chars):
            compressed = _remove_turkish_fillers(compressed)
            compressed = _extract_core_turkish(compressed)

    # 3️⃣ Final cleanup
    compressed = re.sub(r"\s+", " ", compressed).strip()

    # 4️⃣ Token estimates
    optimized_tokens = estimate_tokens(compressed, lang=lang)
    savings_percent = round(
        100 * (original_tokens - optimized_tokens) / max(1, original_tokens), 2
    )

    return compressed, original_tokens, optimized_tokens, savings_percent


# ---------------------------------------------------------------------------
# Example / CLI usage
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    import sys

    if len(sys.argv) < 2:
        print("Usage: python compressor.py 'your prompt here' [en|tr]")
        print("  Lang can be forced with 'en' or 'tr' after the prompt.")
        sys.exit(1)

    # Parse optional lang suffix
    args = sys.argv[1:]
    prompt = args[0]
    lang = "auto"
    if len(args) > 1 and args[1] in ("en", "tr"):
        lang = args[1]
        prompt = " ".join(args[:-1])  # re‑join in case prompt had spaces

    optimized, orig, optok, savings = compress_prompt(prompt, lang=lang)

    print(f"\nOriginal prompt ({lang or 'auto'}): {prompt}")
    print(f"Original tokens : {orig}")
    print(f"\nOptimized prompt: {optimized}")
    print(f"Optimized tokens: {optoks}")
    print(f"Savings         : {savings}%\n")