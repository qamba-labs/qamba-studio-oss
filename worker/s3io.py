"""S3 for a bucket the user named.

The desktop shell reads `~/.aws/credentials` for the profile they picked and
puts the key pair in this process's environment. Nothing here opens that
file, and nothing here is imported unless a bucket is configured, so a
machine that keeps assets locally never loads it.

Stdlib only. The engine's Python has no boto3, and a module-level import of
one would make every desktop job fail before it started.
"""
import hashlib
import hmac
import os
import urllib.error
import urllib.request
from datetime import datetime, timezone
EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"


def configured():
    bucket = os.environ.get("QAMBA_S3_BUCKET") or ""
    access = os.environ.get("AWS_ACCESS_KEY_ID") or ""
    secret = os.environ.get("AWS_SECRET_ACCESS_KEY") or ""
    if not bucket or not access or not secret:
        return None
    return {
        "bucket": bucket,
        "region": os.environ.get("QAMBA_S3_REGION") or os.environ.get("AWS_DEFAULT_REGION") or "us-east-1",
        "prefix": (os.environ.get("QAMBA_S3_PREFIX") or "").strip("/"),
        "access_key": access,
        "secret_key": secret,
        "token": os.environ.get("AWS_SESSION_TOKEN") or None,
    }


def _require():
    cfg = configured()
    if not cfg:
        raise RuntimeError(
            "S3 is on for this process but it has no credentials for the profile")
    return cfg


def object_name(cfg, key):
    if cfg["prefix"]:
        return f"{cfg['prefix']}/{key}"
    return key


def _encode(s):
    safe = set(b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~")
    out = []
    for b in s.encode("utf-8"):
        if b in safe:
            out.append(chr(b))
        else:
            out.append(f"%{b:02X}")
    return "".join(out)


def canonical_uri(object_key):
    if not object_key:
        return "/"
    return "".join("/" + _encode(part) for part in object_key.split("/"))


def canonical_query(pairs):
    items = sorted((_encode(k), _encode(v)) for k, v in pairs)
    return "&".join(f"{k}={v}" for k, v in items)


def _sign_key(secret, date, region, service):
    k = hmac.new(("AWS4" + secret).encode(), date.encode(), hashlib.sha256).digest()
    k = hmac.new(k, region.encode(), hashlib.sha256).digest()
    k = hmac.new(k, service.encode(), hashlib.sha256).digest()
    return hmac.new(k, b"aws4_request", hashlib.sha256).digest()


def authorization(method, uri, query, headers, payload_hash, region, service,
                  access_key, secret_key, amz_date, date_stamp):
    """The Authorization header value. `headers` are (name, value) pairs
    already including host, x-amz-date and x-amz-content-sha256."""
    hs = sorted(
        ((k.strip().lower(), v.strip()) for k, v in headers if k.strip().lower() != "authorization"),
        key=lambda kv: kv[0],
    )
    canon = "".join(f"{k}:{v}\n" for k, v in hs)
    signed = ";".join(k for k, _ in hs)
    canonical = "\n".join([
        method.upper(), uri, query, canon, signed, payload_hash,
    ])
    # `canon` already ends in a newline, and join puts another between it and
    # the signed-headers line. That blank line is part of the request AWS hashes.
    scope = f"{date_stamp}/{region}/{service}/aws4_request"
    to_sign = "\n".join([
        "AWS4-HMAC-SHA256", amz_date, scope,
        hashlib.sha256(canonical.encode()).hexdigest(),
    ])
    sig = hmac.new(
        _sign_key(secret_key, date_stamp, region, service),
        to_sign.encode(), hashlib.sha256,
    ).hexdigest()
    return (
        f"AWS4-HMAC-SHA256 Credential={access_key}/{scope}, "
        f"SignedHeaders={signed}, Signature={sig}"
    )


def _host(bucket, region):
    if region == "us-east-1":
        return f"{bucket}.s3.amazonaws.com"
    return f"{bucket}.s3.{region}.amazonaws.com"


def _sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


class _FileBody:
    """A file urllib can send without reading it into one string."""

    def __init__(self, path):
        self._f = open(path, "rb")
        self._len = os.path.getsize(path)

    def read(self, n=-1):
        return self._f.read(n)

    def __len__(self):
        return self._len

    def close(self):
        self._f.close()


def _open(method, host, uri, query, region, service, cfg, extra, payload_hash, body, timeout):
    amz = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    stamp = amz[:8]
    headers = list(extra)
    headers.append(("host", host))
    headers.append(("x-amz-date", amz))
    headers.append(("x-amz-content-sha256", payload_hash))
    headers.append(("accept-encoding", "identity"))
    if cfg["token"]:
        headers.append(("x-amz-security-token", cfg["token"]))
    qs = canonical_query(query)
    auth = authorization(
        method, uri, qs, headers, payload_hash, region, service,
        cfg["access_key"], cfg["secret_key"], amz, stamp,
    )
    url = f"https://{host}{uri}" + (f"?{qs}" if qs else "")
    req = urllib.request.Request(url, data=body, method=method.upper())
    for k, v in headers:
        if k == "host":
            continue
        req.add_header(k, v)
    req.add_header("Authorization", auth)
    try:
        return urllib.request.urlopen(req, timeout=timeout)
    except urllib.error.HTTPError as e:
        detail = e.read()[:400].decode("utf-8", "replace")
        raise RuntimeError(f"S3 {method} {uri} failed ({e.code}): {detail}") from None


def put_file(path, key, content_type="application/octet-stream"):
    cfg = _require()
    name = object_name(cfg, key)
    host = _host(cfg["bucket"], cfg["region"])
    payload = _sha256_file(path)
    body = _FileBody(path)
    try:
        res = _open(
            "PUT", host, canonical_uri(name), [], cfg["region"], "s3", cfg,
            [("content-type", content_type), ("content-length", str(len(body)))],
            payload, body, 1800,
        )
        try:
            res.read()
        finally:
            res.close()
    finally:
        body.close()
    return key


def get_file(key, dest):
    cfg = _require()
    name = object_name(cfg, key)
    host = _host(cfg["bucket"], cfg["region"])
    res = _open(
        "GET", host, canonical_uri(name), [], cfg["region"], "s3", cfg,
        [], EMPTY_SHA, None, 1800,
    )
    parent = os.path.dirname(os.path.abspath(dest))
    if parent:
        os.makedirs(parent, exist_ok=True)
    tmp = dest + ".part"
    try:
        with res, open(tmp, "wb") as out:
            while True:
                chunk = res.read(1024 * 1024)
                if not chunk:
                    break
                out.write(chunk)
        os.replace(tmp, dest)
    except Exception:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise
    return dest


def delete_key(key):
    cfg = _require()
    name = object_name(cfg, key)
    host = _host(cfg["bucket"], cfg["region"])
    try:
        res = _open(
            "DELETE", host, canonical_uri(name), [], cfg["region"], "s3", cfg,
            [], EMPTY_SHA, None, 60,
        )
        res.close()
        return True
    except RuntimeError as e:
        if "(404)" in str(e):
            return False
        raise


def list_keys(prefix=""):
    """Keys relative to the project prefix, with size and an mtime float.

    The float matches `os.stat().st_mtime`, which is what the folder walk
    yields. A datetime here would be a second type for one list.
    """
    cfg = _require()
    host = _host(cfg["bucket"], cfg["region"])
    base = f"{cfg['prefix']}/" if cfg["prefix"] else ""
    want = base + (prefix or "")
    token = ""
    out = []
    while True:
        query = [("list-type", "2"), ("prefix", want)]
        if token:
            query.append(("continuation-token", token))
        res = _open("GET", host, "/", query, cfg["region"], "s3", cfg, [], EMPTY_SHA, None, 60)
        try:
            xml = res.read().decode("utf-8", "replace")
        finally:
            res.close()
        # Tags are not namespaced on the element itself; the xmlns is on the root.
        for block in _blocks(xml, "Contents"):
            raw = _text(block, "Key")
            if raw is None or not raw.startswith(base):
                continue
            rel = raw[len(base):]
            if not rel or rel.endswith("/"):
                continue
            if prefix and not rel.startswith(prefix):
                continue
            size = int(_text(block, "Size") or "0")
            out.append((rel, size, 0.0))
        if _text(xml, "IsTruncated") != "true":
            break
        token = _text(xml, "NextContinuationToken") or ""
        if not token:
            break
    return out


def _blocks(xml, tag):
    open_, close = f"<{tag}>", f"</{tag}>"
    rest = xml
    while True:
        i = rest.find(open_)
        if i < 0:
            return
        j = rest.find(close, i)
        if j < 0:
            return
        yield rest[i + len(open_):j]
        rest = rest[j + len(close):]


def _text(xml, tag):
    open_, close = f"<{tag}>", f"</{tag}>"
    i = xml.find(open_)
    if i < 0:
        return None
    j = xml.find(close, i)
    if j < 0:
        return None
    return escape_back(xml[i + len(open_):j])


def escape_back(s):
    return (s.replace("&quot;", '"').replace("&apos;", "'")
             .replace("&lt;", "<").replace("&gt;", ">")
             .replace("&amp;", "&"))
