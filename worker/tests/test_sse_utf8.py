"""`_iter_sse` must not lose UTF-8 text (editor-llm-lora-perf.md LLM-4).

A real `requests.Response`, not a double: the failure lived in requests' own
decoding (Latin-1 for an uncharset'ed text/event-stream) and in
`str.splitlines()` treating U+0085/U+2028/U+2029 as line ends."""
import io
import json

import requests

import llm


class _Trickle(io.RawIOBase):
    """A socket that hands over one byte per read, so every multi-byte character
    straddles a transport chunk."""

    def __init__(self, data):
        self._b = io.BytesIO(data)

    def readable(self):
        return True

    def read(self, n=-1):
        return self._b.read(1)


def _resp(body: bytes, ctype: str, trickle=False):
    r = requests.models.Response()
    r.status_code = 200
    r.headers["Content-Type"] = ctype
    r.raw = _Trickle(body) if trickle else io.BytesIO(body)
    # what HTTPAdapter.build_response does: Latin-1 for a text/* without charset
    r.encoding = requests.utils.get_encoding_from_headers(r.headers)
    return r


def _body(texts):
    out = b""
    for t in texts:
        ev = {"choices": [{"delta": {"content": t}}]}
        out += b"data: " + json.dumps(ev, ensure_ascii=False).encode("utf-8") + b"\n\n"
    return out + b"data: [DONE]\n\n"


def _texts(resp):
    return [e["choices"][0]["delta"]["content"] for e in llm._iter_sse(resp)]


TEXTS = ["مرحبا", "a b", "tab\u0085end", "plain"]


def test_no_charset_keeps_arabic_and_separators():
    assert _texts(_resp(_body(TEXTS), "text/event-stream")) == TEXTS


def test_with_charset_keeps_unicode_line_separators():
    assert _texts(_resp(_body(TEXTS), "text/event-stream; charset=utf-8")) == TEXTS


def test_one_byte_transport_chunks():
    assert _texts(_resp(_body(TEXTS), "text/event-stream", trickle=True)) == TEXTS


def test_a_str_line_still_parses():
    class Str:
        def iter_lines(self, decode_unicode=True):
            return iter(['data: {"x": 1}', "data: [DONE]"])
    assert list(llm._iter_sse(Str())) == [{"x": 1}]
