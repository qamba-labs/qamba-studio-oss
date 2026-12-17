"""The signature is the contract with AWS. A drift here is a request the
bucket refuses, and the error it sends back does not say which byte moved.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import s3io  # noqa: E402


def test_the_documented_sigv4_example_signs_to_the_published_value():
    headers = [
        ("host", "examplebucket.s3.amazonaws.com"),
        ("range", "bytes=0-9"),
        ("x-amz-content-sha256", s3io.EMPTY_SHA),
        ("x-amz-date", "20130524T000000Z"),
    ]
    auth = s3io.authorization(
        "GET", "/test.txt", "", headers, s3io.EMPTY_SHA,
        "us-east-1", "s3",
        "AKIAIOSFODNN7EXAMPLE", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        "20130524T000000Z", "20130524",
    )
    assert auth.endswith(
        "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
    ), auth


def test_a_query_encodes_a_slash_and_sorts():
    assert s3io.canonical_query([("prefix", "abc/def"), ("list-type", "2")]) == \
        "list-type=2&prefix=abc%2Fdef"


def test_list_blocks_come_back_without_the_project_prefix(monkeypatch):
    xml = """<ListBucketResult>
      <Contents><Key>proj/images/a.png</Key><Size>12</Size></Contents>
      <Contents><Key>proj/video/b.mp4</Key><Size>99</Size></Contents>
      <IsTruncated>false</IsTruncated>
    </ListBucketResult>"""

    class Res:
        def read(self):
            return xml.encode()
        def close(self):
            pass

    monkeypatch.setenv("QAMBA_S3_BUCKET", "qamba-studio-1")
    monkeypatch.setenv("QAMBA_S3_REGION", "us-east-1")
    monkeypatch.setenv("QAMBA_S3_PREFIX", "proj")
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "AKIA")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "secret")
    monkeypatch.setattr(s3io, "_open", lambda *a, **k: Res())
    assert s3io.list_keys() == [("images/a.png", 12, 0.0), ("video/b.mp4", 99, 0.0)]
    assert s3io.list_keys("images/") == [("images/a.png", 12, 0.0)]
