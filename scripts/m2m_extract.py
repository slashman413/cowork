"""Markdown -> minimal markdown for LLM context.
Strips script/style, extracts visible text, keeps alt/title/aria-label.
NOT for user-facing HTML -> MD conversion (no link/tag fidelity)."""
import re
from html.parser import HTMLParser

import html as _html

_BLOCK = {"p", "li", "tr", "div", "section", "article", "header",
          "footer", "ul", "ol", "table", "h1", "h2", "h3", "h4", "h5", "h6"}
_SPACING = _BLOCK | {"br", "span", "em", "strong", "i", "b", "u", "s", "a",
                     "code", "td", "th", "img", "blockquote", "figcaption", "dt", "dd"}
_KEEP_ATTRS = {"alt", "title", "aria-label"}


class _P(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=False)
        self.skip = 0
        self.parts = []

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style"):
            self.skip += 1
            return
        if tag in _SPACING:
            self.parts.append(" ")
        for name, val in attrs:
            if val and name in _KEEP_ATTRS:
                self.parts.append(f"[{val}]")
        if tag in ("img", "br"):
            self.parts.append(" ")

    def handle_endtag(self, tag):
        if tag in ("script", "style"):
            if self.skip > 0:
                self.skip -= 1
            self.parts.append(" ")
        elif tag in _SPACING:
            self.parts.append(" ")

    def handle_startendtag(self, tag, attrs):
        if tag in ("script", "style"):
            return
        self.handle_starttag(tag, attrs)
        if tag in _SPACING:
            self.parts.append(" ")

    def handle_data(self, data):
        if self.skip == 0 and data:
            self.parts.append(data)

    def handle_entityref(self, n):
        if self.skip == 0:
            self.parts.append(_html.unescape(f"&{n};"))

    def handle_charref(self, n):
        if self.skip == 0:
            self.parts.append(_html.unescape(f"&#{n};"))


_SCRIPT = re.compile(r"<script\b[^>]*>.*?</script\s*>", re.DOTALL | re.IGNORECASE)


def extract(text):
    text = (text or "").strip()
    if not text:
        return {}
    text = _SCRIPT.sub(" ", text)
    p = _P()
    try:
        p.feed(text)
        p.close()
    except Exception:
        pass
    txt = " ".join("".join(p.parts).split())
    if txt:
        return {"text": txt}
    return {"html": text[:2000]}
