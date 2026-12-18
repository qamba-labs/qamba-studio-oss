"""The 3D blocking layout of a scene: one model call that turns a scene's beats, its continuity map and
the bible into a small 3D set, who stands where in each shot, and each shot's camera.

WHY. A storyboard panel is drawn by an image model from words and reference sheets, and words are
weak at exactly what a storyboard is for: where the camera is and where each person stands. Measured
on the test project's scene 1 (TORII, twelve shots), panels drawn with a rendered blocking frame as an
extra reference followed the written camera and placement on every shot with MiniMax H3-Image and on
ten of twelve with Nano Banana 3 in one request, where the words alone drifted (people swapped sides,
the commander on the wrong landing, a low angle drawn level). The frame is rendered in the browser by
`src/lib/blocking3d` from what this module writes; this module never draws anything.

WHAT THE MODEL WRITES and what code decides. The model writes the PLACE (a few dozen pieces from a
fixed vocabulary), who stands where, and each shot's camera in storyboard words (who, how big, from
which side, how high). Code turns the words into a camera position (`camera.ts`), stands people on
whatever is under them (a raycast), and colours them from a key. Asking for numbers for a camera eye
is what this avoids: a model's invented eye point routinely lands inside a wall or frames nothing.

Invariant #6 is untouched: nothing here writes a prompt format. The output is stored on
`scenes.meta.layout3d`; panel prompts only ever say "match the blocking picture".

`normalize_layout` is authoritative. The renderer has a tolerant twin (`layout.ts`); this one is the
stricter of the two because it runs once, where the model's mistakes can still be asked about.
"""

from __future__ import annotations

import json
import math
import re

# Vocabularies. Kept in step with src/lib/blocking3d/layout.ts and poses.ts by
# worker/tests/test_layout3d.py, which parses the TypeScript.
MATERIALS = (
    "stone", "wood", "red_lacquer", "metal", "concrete", "brick", "plaster", "glass", "fabric", "foliage",
    "dirt", "grass", "moss", "sand", "snow", "water", "tile", "asphalt", "carpet", "dark", "white",
    "glow_warm", "glow_cold",
)
PIECE_TYPES = (
    "floor", "box", "stairs", "wall", "building", "gate", "post", "tree", "lamp", "rail", "door", "window",
    "furniture", "vehicle", "rock", "water", "light", "glow",
)
BUILDS = ("woman", "man", "girl", "boy", "large", "creature")
OUTFITS = ("jacket", "robe", "coat", "armor", "dress", "suit", "plain", "cloak")
HAIRS = ("ponytail", "short", "long", "bald", "helmet", "hood", "bun")
ITEMS = (
    "sword", "blade", "knife", "staff", "spear", "bowl", "cup", "rope", "gun", "lantern", "torch", "bag", "book",
    "phone", "box", "bottle", "umbrella", "paper", "shield",
)
POSES = (
    "airborne", "arms_up", "brace", "climb", "crouch", "duck", "fall", "fight", "grab", "hold", "kneel", "lie",
    "look_up", "offer", "point", "raise", "reach", "run", "sit", "sit_chair", "stand", "step_back", "strike",
    "strike_up", "swing", "talk", "turn_head", "walk", "whip",
)
SIZES = ("extreme_wide", "wide", "full", "medium_wide", "medium", "medium_close", "close", "extreme_close", "insert")
ANGLES = ("eye", "low", "high", "overhead", "worm", "dutch")
SIDES = ("front", "front_left", "front_right", "left", "right", "back", "back_left", "back_right", "over_shoulder")
SKIES = ("night", "day", "dusk", "dawn", "overcast", "interior")
WEATHERS = ("clear", "rain", "snow", "fog")

#: The most shots one call lays out. A longer scene is laid out in one call anyway (the set has to be
#: one set), so this only bounds what is kept.
MAX_SHOTS = 40
MAX_PIECES = 80
#: The playable area. A model that writes a 300 m stair produces cameras that frame nothing.
BOUND = 60.0

LAYOUT_CONTRACT = f"""You are the BLOCKING DEPARTMENT of a film studio. You build a scene's set as a simple 3D
model, place the people in it for every shot, and say where each shot's camera is. A renderer draws
your layout as plain clay mannequins in a simple set; an image model then draws the real storyboard
panel from that picture, copying ONLY its camera and where each person stands. So what matters is
geography: the place is laid out once and stays put, people stand where the script and the continuity
map say, and each camera shows what the shot's camera line asks for.

Return ONE JSON object and nothing else:
{{
  "world": {{"ground": <material>, "sky": "night"|"day"|"dusk"|"dawn"|"overcast"|"interior", "weather": "clear"|"rain"|"snow"|"fog"}},
  "set": [<piece>, ...],
  "cast": {{"<name>": {{"build": <build>, "height": <metres>, "outfit": <outfit>, "hair": <hair>, "glow": true|false}}}},
  "shots": [{{"shot": 1, "people": [<placement>, ...], "props": [<loose prop>, ...], "camera": <camera>}}, ...]
}}

COORDINATES. Metres. y is up and the ground is y = 0. Pick a front for the place and keep it. A yaw is in
degrees around y: 0 faces +z, 90 faces +x, 180 faces -z, -90 faces -x. A person's right hand is on their
-x side when they face +z. Keep the whole playable area inside {int(BOUND)} m of the origin: compress a
long distance (a forty-metre stair can be twelve) rather than build something a camera cannot frame.

SET PIECES (every piece has "type"; give the ones a shot or a person refers to an "id"):
- floor  {{at:[x,y,z], size:[w,d], material}}  a flat surface whose top is at y
- box    {{at:[x,y,z] bottom centre, size:[w,h,d], yaw, material}}  platforms, terraces, landings, plinths,
         counters, cliffs. People can stand on top of a box. Fill a raised area down to the ground.
- stairs {{from:[x,y,z], to:[x,y,z], width, material}}  a flight between two edge-centre points; people can
         stand on it. Build a hillside beside a stair as a wide stairs or boxes of moss/dirt.
- wall   {{from:[x,z], to:[x,z], height, thickness, at:[0,base_y,0], material}}
- building {{at:[x,y,z] bottom centre, size:[w,h,d], yaw, material, roof:"flat"|"gable"|"pagoda"|"none",
         door:{{side:"front"|"back"|"left"|"right", glow:"warm"|"cold"|null}}}}  front is the +z face at
         yaw 0, left is +x, right is -x. Its door can be a camera subject as "<id>.door".
- gate   {{at, width, height, style:"torii"|"arch"|"frame", yaw, material}}
- post, rock {{at, height or size, material}}; rail {{from:[x,y,z], to:[x,y,z], height}}
- tree   {{points:[[x,z],...], height, kind:"conifer"|"round"|"palm"|"bare"}}  stands on whatever is under it
- lamp   {{at, kind:"stone_lantern"|"street"|"candle"|"lantern", height, glow}}  lit
- door, window {{at bottom centre, yaw, width, height, glow}}; furniture {{at, kind:"table"|"chair"|"bed"|
         "desk"|"counter"|"shelf"|"bench"|"crate"|"barrel"|"sofa", yaw, size}}; vehicle {{at, kind:"car"|
         "truck"|"cart"|"boat", yaw}}; water {{at, size:[w,d]}}
- light  {{at, glow, strength}}  an unseen source; glow {{at, radius, glow:"cold"|"warm"|"white"|"red"|
         "green"|"purple"}}  a visible glowing thing (a pod, a portal, a fire)
Materials: {", ".join(MATERIALS)}.

CAST. Every person in the scene once: build {"|".join(BUILDS)}, standing height in metres, outfit
{"|".join(OUTFITS)}, hair {"|".join(HAIRS)} ("helmet" for armour and masked troops), glow true for a
glowing chest. Read the bible line; a crowd of identical extras is one cast name used many times.

PLACEMENTS, one per visible person per shot: {{"name", "at":[x,z] (stands on whatever is there) or
[x,y,z] (pinned: airborne, hanging), "face": <yaw> or "toward:<name or piece id>" or "away:<...>",
"pose", "hold": {{"right": <item>, "left": <item>}}}}.
Poses: {", ".join(POSES)}.
Items: {", ".join(ITEMS)}.
Loose props: {{"item", "at":[x,y,z], "yaw"}}.

CAMERA, in storyboard words; code turns them into a position:
{{"subject": "<name>" | ["<name>", "<name>"] | "<piece id>" | "<item of one of this shot's props>" | [x,y,z],
  "size": {"|".join(SIZES)},
  "angle": {"|".join(ANGLES)},
  "side": {"|".join(SIDES)},   relative to the subject's own facing: front sees their face, back sees
                                their back, left/right see their left/right side
  "over": "<name>"   with side "over_shoulder": the person whose shoulder the camera looks past
  "lens": <mm, optional: 20-35 wide, 50 normal, 85+ long>}}
Do NOT give eye or look_at numbers.

RULES
1. One shot per numbered shot given, in order, numbered from 1. Never merge or skip shots.
2. Place every person the shot's text puts in the frame or just at its edge. People named only as a
   voice from off screen are not placed.
3. GEOGRAPHY HOLDS. The continuity map is the authority on where people are and what they face. A person
   who does not move between two shots keeps exactly the same "at". Distances, sides and heights stay
   consistent from shot to shot: if she is at the top of the stair in shot 1, she is there in shot 7.
4. Build every named feature of the location that the shots refer to, with an id, where the map puts it.
5. Read each shot's camera line for size, angle and side, and pick the subject the line is about. An
   insert on part of a person (a hand, a claw, a foot) uses that PERSON as the subject with size
   "insert". An insert on something loose (a rope that falls, a blade on the ground, a bowl set down)
   puts it in the shot's props and uses its item name as the subject. An insert on a built thing uses
   its piece id. A bare point is the last resort, and a door is never the subject of an insert on
   anything else.
6. Keep it simple: 10-40 set pieces. Clay figures and simple shapes are the point; detail is wasted.
"""


def _num(v, d=None):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) else d


def _vec(v, n):
    if isinstance(v, (list, tuple)) and len(v) >= n and all(_num(x) is not None for x in v[:n]):
        return [max(-BOUND * 3, min(BOUND * 3, float(x))) for x in v[:n]]
    return None


def _pick(v, allowed, d=None):
    return v if isinstance(v, str) and v in allowed else d


def _key(name):
    return re.sub(r"[^a-z0-9]+", "", str(name or "").lower())


def normalize_layout(raw, *, shots=None, cast_names=()):
    """Clean a model's layout into the stored shape. `shots` is the number of shots the scene has;
    missing shots are filled (the previous shot's people, a medium on the first of them) so every beat
    has a frame, and `filled` records which ones were. `cast_names` maps a misspelt or re-cased name
    back onto the bible's own spelling."""
    r = raw if isinstance(raw, dict) else {}
    w = r.get("world") if isinstance(r.get("world"), dict) else {}
    by_key = {_key(n): n for n in cast_names}

    def canon(name):
        if not isinstance(name, str) or not name.strip():
            return None
        return by_key.get(_key(name), name.strip())

    pieces = []
    for p in (r.get("set") or [])[:MAX_PIECES * 2]:
        if not isinstance(p, dict) or p.get("type") not in PIECE_TYPES:
            continue
        q = {k: v for k, v in p.items() if k in (
            "id", "type", "at", "size", "from", "to", "points", "width", "height", "thickness", "radius", "yaw",
            "material", "kind", "style", "glow", "strength", "door", "roof")}
        q["material"] = _pick(p.get("material"), MATERIALS)
        if q["material"] is None:
            q.pop("material")
        if "at" in q:
            q["at"] = _vec(q["at"], 3)
            if q["at"] is None:
                q.pop("at")
        t = q["type"]
        if t == "tree":
            pts = [x for x in (_vec(x, 2) for x in (p.get("points") or [])) if x]
            if not pts:
                continue
            q["points"] = pts[:40]
        elif t in ("stairs", "rail"):
            if not (_vec(p.get("from"), 3) and _vec(p.get("to"), 3)):
                continue
            q["from"], q["to"] = _vec(p["from"], 3), _vec(p["to"], 3)
        elif t == "wall":
            if not (_vec(p.get("from"), 2) and _vec(p.get("to"), 2)):
                continue
            q["from"], q["to"] = _vec(p["from"], 2), _vec(p["to"], 2)
        elif "at" not in q:
            continue
        if isinstance(q.get("id"), str):
            q["id"] = re.sub(r"[^A-Za-z0-9_.-]+", "_", q["id"])[:40]
        pieces.append(q)
        if len(pieces) >= MAX_PIECES:
            break

    cast = {}
    for name, c in (r.get("cast") or {}).items() if isinstance(r.get("cast"), dict) else []:
        n = canon(name)
        if not n:
            continue
        c = c if isinstance(c, dict) else {}
        build = _pick(c.get("build"), BUILDS, "man")
        cast[n] = {
            "build": build,
            "height": max(0.6, min(3.2, _num(c.get("height"), 1.65 if build in ("woman", "girl") else 1.75))),
            "outfit": _pick(c.get("outfit"), OUTFITS, "plain"),
            "hair": _pick(c.get("hair"), HAIRS, "short"),
            "glow": c.get("glow") is True,
        }

    got = {}
    for s in (r.get("shots") or [])[:MAX_SHOTS * 2]:
        if not isinstance(s, dict):
            continue
        n = int(_num(s.get("shot"), len(got) + 1))
        if n < 1 or n in got:
            continue
        people = []
        for pl in s.get("people") or []:
            if not isinstance(pl, dict):
                continue
            nm = canon(pl.get("name"))
            at = _vec(pl.get("at"), 3) if isinstance(pl.get("at"), (list, tuple)) and len(pl.get("at")) >= 3 else _vec(pl.get("at"), 2)
            if not nm or not at:
                continue
            face = pl.get("face")
            if isinstance(face, str):
                m = re.match(r"^\s*(toward|away)\s*:\s*(.+)$", face)
                face = f"{m.group(1)}:{canon(m.group(2)) or m.group(2).strip()}" if m else 0
            else:
                face = _num(face, 0)
            hold = pl.get("hold") if isinstance(pl.get("hold"), dict) else {}
            hold = {k: v for k, v in (("right", _pick(hold.get("right"), ITEMS)), ("left", _pick(hold.get("left"), ITEMS))) if v}
            people.append({"name": nm, "at": at, "face": face, "pose": _pick(pl.get("pose"), POSES, "stand"),
                           **({"hold": hold} if hold else {})})
            if nm not in cast:
                cast[nm] = {"build": "man", "height": 1.75, "outfit": "plain", "hair": "short", "glow": False}
        props = []
        for pr in s.get("props") or []:
            if isinstance(pr, dict) and _pick(pr.get("item"), ITEMS) and _vec(pr.get("at"), 3):
                props.append({"item": pr["item"], "at": _vec(pr["at"], 3), "yaw": _num(pr.get("yaw"), 0)})
        c = s.get("camera") if isinstance(s.get("camera"), dict) else {}
        subj = c.get("subject")
        if isinstance(subj, str):
            subj = canon(subj) or subj
        elif isinstance(subj, list) and subj and all(isinstance(x, str) for x in subj):
            subj = [canon(x) or x for x in subj][:4]
        else:
            subj = _vec(subj, 3) or (people[0]["name"] if people else [0, 1, 0])
        cam = {"subject": subj, "size": _pick(c.get("size"), SIZES, "medium"),
               "angle": _pick(c.get("angle"), ANGLES, "eye"), "side": _pick(c.get("side"), SIDES, "front")}
        if cam["side"] == "over_shoulder":
            over = canon(c.get("over"))
            if over:
                cam["over"] = over
            else:
                cam["side"] = "front"
        if _num(c.get("lens")) is not None:
            cam["lens"] = max(12, min(200, float(c["lens"])))
        if _vec(c.get("eye"), 3) and _vec(c.get("look_at"), 3):
            cam["eye"], cam["look_at"] = _vec(c["eye"], 3), _vec(c["look_at"], 3)
        got[n] = {"shot": n, "people": people, "props": props, "camera": cam}

    out_shots, filled = [], []
    total = shots if isinstance(shots, int) and shots > 0 else (max(got) if got else 0)
    for n in range(1, min(total, MAX_SHOTS) + 1):
        if n in got:
            out_shots.append(got[n])
            continue
        prev = out_shots[-1] if out_shots else None
        people = json.loads(json.dumps(prev["people"])) if prev else []
        out_shots.append({"shot": n, "people": people, "props": [],
                          "camera": {"subject": people[0]["name"] if people else [0, 1, 0], "size": "medium",
                                     "angle": "eye", "side": "front"}})
        filled.append(n)

    world = {"ground": _pick(w.get("ground"), MATERIALS, "dirt"), "sky": _pick(w.get("sky"), SKIES, "day"),
             "weather": _pick(w.get("weather"), WEATHERS, "clear")}
    return {"v": 1, "world": world, "set": pieces, "cast": cast, "shots": out_shots, "filled": filled}


def visible_cast(beat):
    """Who a beat's own text puts in frame: its cast, minus anyone whose every line is off screen."""
    meta = beat.get("meta") or {}
    cast = [c for c in (meta.get("cast") or []) if isinstance(c, str)]
    voices = {}
    for d in beat.get("dialogue") or []:
        if isinstance(d, dict) and d.get("speaker"):
            voices.setdefault(d["speaker"], []).append(bool(d.get("offscreen")))
    return [c for c in cast if not (c in voices and all(voices[c]))]


def layout_issues(raw, beats, cast_names=()):
    """What is wrong with a model's layout that one re-ask can fix. Pure. Phrased as instructions."""
    r = raw if isinstance(raw, dict) else {}
    issues = []
    shots = {}
    for s in r.get("shots") or []:
        if isinstance(s, dict) and _num(s.get("shot")) is not None:
            shots[int(s["shot"])] = s
    if len(beats) and not shots:
        return [f"Write all {len(beats)} shots; the layout has none."]
    missing = [i for i in range(1, len(beats) + 1) if i not in shots]
    if missing:
        issues.append(f"Shots {', '.join(map(str, missing[:12]))} are missing; write every shot 1..{len(beats)}.")
    ids = {p.get("id") for p in (r.get("set") or []) if isinstance(p, dict) and p.get("id")}
    ids |= {f"{i}.door" for i in list(ids)}
    known = {_key(n) for n in cast_names} | {_key(n) for n in (r.get("cast") or {})}
    for i, b in enumerate(beats, start=1):
        s = shots.get(i)
        if not s:
            continue
        placed = {_key(p.get("name")) for p in (s.get("people") or []) if isinstance(p, dict)}
        loose = {_key(pr.get("item")) for pr in (s.get("props") or []) if isinstance(pr, dict)}
        lost = [c for c in visible_cast(b) if _key(c) not in placed]
        if lost:
            issues.append(f"Shot {i}: place {', '.join(lost)} (the shot's text puts them in frame).")
        subj = (s.get("camera") or {}).get("subject") if isinstance(s.get("camera"), dict) else None
        names = [subj] if isinstance(subj, str) else (subj if isinstance(subj, list) and subj and isinstance(subj[0], str) else [])
        unknown = [n for n in names if _key(n) not in placed and _key(n) not in loose and n not in ids and _key(n) not in known]
        if unknown:
            issues.append(f"Shot {i}: the camera subject {unknown[0]!r} is not a placed person, a prop in the shot or a set piece id.")
    return issues


def _line(x, n=320):
    x = re.sub(r"\s+", " ", str(x or "")).strip()
    return x if len(x) <= n else x[: n - 1] + "…"


def layout_messages(scene, beats, location=None, cast_rows=(), *, issues=None, previous=None):
    """The user message for one scene. `beats` are in the scene's order; `location` is the bible entry
    (name, identity_line, doc); `cast_rows` are bible entries for everyone the scene casts."""
    meta = scene.get("meta") or {}
    block = meta.get("blocking") if isinstance(meta.get("blocking"), dict) else {}
    lines = [f"SCENE {scene.get('slug') or ''}: {_line(meta.get('time') or '', 80)}".strip()]
    if location:
        doc = location.get("doc") or {}
        lines.append(f"LOCATION {location.get('name')}: {_line(location.get('identity_line'), 400)}")
        if doc.get("scale"):
            lines.append(f"Scale: {_line(doc['scale'], 300)}")
        feats = [f for f in (doc.get("features") or []) if isinstance(f, str)]
        if feats:
            lines.append("Named features: " + "; ".join(_line(f, 120) for f in feats[:12]))
        if doc.get("light_sources"):
            lines.append(f"Light: {_line(doc['light_sources'], 240)}")
    if block.get("map"):
        lines.append(f"CONTINUITY MAP: {_line(block['map'], 700)}")
    if isinstance(block.get("start"), dict) and block["start"]:
        lines.append("Where everyone starts: " + "; ".join(
            f"{n} at {_line((v or {}).get('at'), 100)}, facing {_line((v or {}).get('facing'), 60)}, {_line((v or {}).get('doing'), 80)}"
            for n, v in list(block["start"].items())[:10] if isinstance(v, dict)))
    lines.append("CAST:")
    for c in cast_rows:
        lines.append(f"- {c.get('name')}: {_line(c.get('identity_line'), 300)}")
    lines.append(f"SHOTS ({len(beats)}):")
    for i, b in enumerate(beats, start=1):
        bm = b.get("meta") or {}
        pos = bm.get("positions") if isinstance(bm.get("positions"), dict) else {}
        parts = [f"{i}. CAMERA: {_line(b.get('camera'), 260)}", f"   ACTION: {_line(b.get('action'), 420)}"]
        vis = visible_cast(b)
        if vis:
            parts.append(f"   IN FRAME: {', '.join(vis)}")
        if pos:
            parts.append("   POSITIONS: " + "; ".join(f"{n}: {_line(v, 140)}" for n, v in list(pos.items())[:8]))
        lines.extend(parts)
    if issues and previous:
        lines.append("YOUR PREVIOUS LAYOUT (fix these problems and return the whole corrected layout):")
        lines.extend(f"- {x}" for x in issues)
        lines.append(json.dumps(previous)[:24000])
    return [{"role": "user", "content": "\n".join(lines)}]


def scene_layout(scene, beats, location, cast_rows, *, ask, log=print):
    """Lay out one scene. `ask(system, messages) -> text` makes the model call. One re-ask when the
    first answer has problems a re-ask can fix; then the layout is normalised and its gaps filled."""
    from llm import json_repair  # local: llm imports this module's callers, not the reverse

    names = [c.get("name") for c in cast_rows if c.get("name")]
    text = ask(LAYOUT_CONTRACT, layout_messages(scene, beats, location, cast_rows))
    raw = json_repair(text)
    issues = layout_issues(raw, beats, names)
    if issues:
        log(f"layout3d {scene.get('slug')}: re-asking ({len(issues)} issue(s)): {issues[0]}")
        try:
            raw2 = json_repair(ask(LAYOUT_CONTRACT, layout_messages(scene, beats, location, cast_rows,
                                                                    issues=issues, previous=raw)))
            if len(layout_issues(raw2, beats, names)) <= len(issues):
                raw = raw2
        except Exception as e:  # noqa: BLE001 — the first answer still stands
            log(f"layout3d {scene.get('slug')}: re-ask failed ({e}); keeping the first answer")
    out = normalize_layout(raw, shots=len(beats), cast_names=names)
    for s, b in zip(out["shots"], beats):
        if b.get("id"):
            s["beat_id"] = b["id"]
    out["issues"] = layout_issues(raw, beats, names)
    return out
