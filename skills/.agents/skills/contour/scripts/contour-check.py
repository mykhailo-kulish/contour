#!/usr/bin/env python3
"""Contour v0.7 model checker.

A Contour model is one model at one level. It can be completed top-down —
from the Actors the System serves and the Functions they need — or bottom-up,
from the Components and Interfaces found in source code. This checker reports
two kinds of finding:

  CONTRADICTION  something that can't be true however the model was started:
                 an unknown reference, a Data Object with two owners, a
                 response map that misses an outcome. The model is wrong.
  GAP            something not filled in yet. Each gap says what the next step
                 would be from each direction. The model is incomplete.

    python3 skills/contour-check.py engine/contour-engine.yaml
    python3 skills/contour-check.py MODEL.yaml --bundles path/to/bundles
    python3 skills/contour-check.py MODEL.yaml --no-library
    python3 skills/contour-check.py MODEL.yaml --binds "Place Order" [--binds "Order" ...]
    python3 skills/contour-check.py MODEL.yaml --scope "Place Order" [--scope "Order" ...]
    python3 skills/contour-check.py MODEL.yaml --plan openspec/changes/NAME [--committed]
    python3 skills/contour-check.py --engine http://localhost:8000/mcp --system NAME --plan openspec/changes/NAME [--committed]

Since v0.7 a model may name Bundles (Section 3.6). The global Bundles it names live in a library
of YAML files (`bundles/` beside this script's repository, or --bundles DIR); with the library the
checker resolves them, expands what they include, and works out what binds each element. Without
one (--no-library, or no such directory) a Bundle name the model does not define itself cannot be
checked, and is reported as a gap rather than guessed at.

--binds lists what binds an element instead of checking the model: every Requirement and Guardrail in
its effective set (Section 3.6), and where each comes from. A name that several elements share, such as
a Function and an Event, lists them all.

--scope names the elements a change touches, and lists what it can disturb one step away with what binds
it all. --plan checks a change planned with OpenSpec and the Contour preset (presets/): that the elements,
rules and Functions it names are in the record, that the rules bind what it says, and that it leaves none
out. PENDING is what becomes true once the record change is in; with --committed it is a problem, which is
what to ask for before the code is merged. LOOK AT is what the change can disturb and the plan does not list.

Exit status 1 when there are contradictions or a plan has problems, 0 otherwise; 2 when the command is
wrong, a --binds or --scope name is unknown, or the engine cannot answer.
"""
import argparse
import glob
import json
import os
import re
import sys
import urllib.request
import yaml

PRINCIPLES = {"principle 4: data has a home"}


def check(model, library=None, effective=None):
    """`library`: the global Bundles by name (see load_library), or None when none is loaded.
    `effective`: a dict to fill with each element's effective set, by (type, name)."""
    contradictions, gaps = [], []

    def bad(rule, msg):
        contradictions.append(f"[{rule}] {msg}")

    def gap(rule, msg, top_down, bottom_up):
        gaps.append(f"[{rule}] {msg}\n      top-down:  {top_down}\n      bottom-up: {bottom_up}")

    S = model.get("System") or {"name": "", "description": ""}
    if isinstance(S, list):
        S = S[0]
    funcs = {f["name"]: f for f in S.get("functions", [])}
    data = {d["name"] for d in S.get("dataObjects", [])}
    events = {e["name"] for e in S.get("events", [])}
    comps = {c["name"]: c for c in S.get("components", [])}
    ifaces = {i["name"]: i for i in S.get("interfaces", [])}
    actors = {a["name"]: a for a in model.get("Actor", [])}
    nb = model.get("Neighbour", [])
    nb_funcs = {f"{n['name']}/{f['name']}": f for n in nb for f in n.get("functions", [])}
    nb_ifaces = {i["name"]: (n, i) for n in nb for i in n.get("interfaces", [])}
    nb_events = {e["name"] for n in nb for e in n.get("events", [])}
    own_req = {r["name"]: r for r in model.get("Requirement", [])}
    own_grd = {g["name"]: g for g in model.get("Guardrail", [])}
    reqs, grds = set(own_req), set(own_grd)
    for kind, listed in (("Requirement", model.get("Requirement", [])), ("Guardrail", model.get("Guardrail", []))):
        seen = set()
        for d in listed:
            if d["name"] in seen:
                bad("R5", f"{kind} {d['name']} is defined twice: a name is unique within its home")
            seen.add(d["name"])

    def outcomes(f):
        return {f["result"]} | set((f.get("alternatives") or {}).keys())

    def exposed(i):
        ex = i.get("exposes") or []
        return set(ex if isinstance(ex, list) else ex.keys())

    def event_triggered(name):
        return "consumes" in ((funcs.get(name, {}).get("steps") or [{}])[0])

    # ── References: always contradictions when they don't resolve ─────────
    for a in actors.values():
        for n in a.get("uses", []):
            if n not in funcs:
                bad("R1", f"Actor {a['name']} uses unknown Function {n}")
            elif event_triggered(n):
                bad("R1", f"Actor {a['name']} uses Event-triggered Function {n}")
    for f in funcs.values():
        alts = set((f.get("alternatives") or {}).keys())
        for i, st in enumerate(f.get("steps") or []):
            if "consumes" in st and i:
                bad("R2", f"{f['name']}: consumes is not the first step")
            for verb, pool in (("calls", funcs), ("reads", data), ("modifies", data), ("produces", events),
                               ("consumes", events | nb_events)):
                if verb in st and st[verb] not in pool:
                    bad("R2", f"{f['name']}: {verb} unknown {st[verb]}")
            if "calls" in st and st["calls"] in funcs:
                for k, v in (st.get("becomes") or {}).items():
                    if k not in outcomes(funcs[st["calls"]]):
                        bad("R2", f"{f['name']}: {k} is not an outcome of {st['calls']}")
                    if v not in alts:
                        bad("R2", f"{f['name']}: {v} is not one of its alternatives")
        for st in f.get("steps") or []:
            if "uses" not in st:
                continue
            iname, _, target = st["uses"].partition(" / ")
            mapped = st.get("becomes") or {}
            if iname in nb_ifaces:
                owner_sys, ni = nb_ifaces[iname]
                if ni.get("serves") != S["name"]:
                    bad("R2", f"{f['name']}: {iname} serves {ni.get('serves')}, not {S['name']}")
                elif target not in exposed(ni):
                    bad("R2", f"{f['name']}: {iname} doesn't expose {target}")
                tf = nb_funcs.get(f"{owner_sys['name']}/{target}")
                for k, v in mapped.items():
                    if tf and k != "Unreachable" and k not in outcomes(tf):
                        bad("R2", f"{f['name']}: {k} is not an outcome of {target}")
                    if v not in alts:
                        bad("R2", f"{f['name']}: {v} is not one of its alternatives")
                if "Unreachable" not in mapped:
                    bad("R2", f"{f['name']}: uses {st['uses']} without mapping Unreachable")
                continue
            if iname not in ifaces:
                bad("R2", f"{f['name']}: uses unknown Interface {iname}")
            elif target not in exposed(ifaces[iname]):
                bad("R2", f"{f['name']}: {iname} doesn't expose {target}")
            if "Unreachable" not in mapped:
                bad("R2", f"{f['name']}: uses {st['uses']} without mapping Unreachable")
            for k, v in mapped.items():
                if target in funcs and k != "Unreachable" and k not in outcomes(funcs[target]):
                    bad("R2", f"{f['name']}: {k} is not an outcome of {target}")
                if v not in alts:
                    bad("R2", f"{f['name']}: {v} is not one of its alternatives")
    for i in ifaces.values():
        if i.get("serves") != "System" and i.get("serves") not in actors:
            bad("R3", f"Interface {i['name']} serves unknown caller {i.get('serves')}")
        ex = i.get("exposes") or []
        for n in exposed(i):
            if n not in funcs:
                bad("R3", f"Interface {i['name']} exposes unknown Function {n}")
            elif event_triggered(n):
                bad("R3", f"Interface {i['name']} exposes Event-triggered Function {n}")
            elif isinstance(ex, dict) and set(ex[n].get("responses", {})) != outcomes(funcs[n]):
                bad("R3", f"{i['name']} / {n}: responses don't cover exactly its outcomes")
    for c in comps.values():
        for field, pool, kind in (("performs", funcs, "Function"), ("owns", data, "Data Object"),
                                  ("produces", events, "Event")):
            for n in c.get(field) or []:
                if n not in pool:
                    bad("R4", f"{c['name']} {field} unknown {kind} {n}")
    holders = ([S] + list(funcs.values()) + list(actors.values()) + S.get("dataObjects", [])
               + list(comps.values()) + list(ifaces.values()))
    for h in holders:
        for r in h.get("requirements") or []:
            if r not in reqs:
                bad("R5", f"{h['name']}: undefined Requirement {r}")
        for g in h.get("guardrails") or []:
            if g not in grds:
                bad("R5", f"{h['name']}: undefined Guardrail {g}")
    for x in list(comps.values()) + list(ifaces.values()):
        for b in x.get("rationale") or []:
            ok = (b in reqs or b in grds or b in PRINCIPLES or b.startswith("allocation:")
                  or (b.endswith(" needs") and b[:-6] in actors))
            if not ok:
                bad("R6", f"{x['name']}: rationale '{b}' names nothing in the model")

    # ── Allocation: contradictions when doubled or split; gaps when missing ──
    if comps:
        performer, owner, producer = {}, {}, {}
        for field, index, kind, pool in (("performs", performer, "Function", funcs),
                                         ("owns", owner, "Data Object", data),
                                         ("produces", producer, "Event", events)):
            for c in comps.values():
                for n in c.get(field) or []:
                    if n in index:
                        bad("A1", f"{kind} {n} is allocated to both {index[n]} and {c['name']}")
                    index[n] = c["name"]
            for n in pool:
                if n not in index:
                    gap("A2", f"{kind} {n} isn't allocated to a Component",
                        f"decide which Component {field} it, from the Requirements and Guardrails",
                        f"find where the code implements it and record that Component's `{field}`")
        for f in funcs.values():
            pc = performer.get(f["name"])
            for st in f.get("steps") or []:
                for verb in ("reads", "modifies"):
                    if verb in st and pc and owner.get(st[verb]) not in (None, pc):
                        bad("A3", f"{f['name']} on {pc} {verb} {st[verb]}, owned by {owner[st[verb]]} (principle 4)")
                if "produces" in st and pc and producer.get(st["produces"]) not in (None, pc):
                    bad("A3", f"{f['name']} on {pc} produces {st['produces']}, allocated to {producer[st['produces']]}")
                if "calls" in st and pc and performer.get(st["calls"]) not in (None, pc):
                    bad("A3", f"{f['name']} on {pc} calls {st['calls']} on {performer[st['calls']]}: `calls` stays "
                              f"within a Component; redesign — allocate both to one Component, or expose "
                              f"{st['calls']} on an Interface serving System and make the step `uses`")
        # An Interface belongs to the Component that performs the Functions it exposes.
        host = {}
        for i in ifaces.values():
            hosts = {performer[n] for n in exposed(i) if n in performer}
            if len(hosts) > 1:
                bad("A5", f"Interface {i['name']} exposes Functions of more than one Component "
                          f"({', '.join(sorted(hosts))}): an Interface exposes only Functions one Component performs")
            elif hosts:
                host[i["name"]] = hosts.pop()
            else:
                gap("A4", f"Interface {i['name']} has no Component yet: none of the Functions it exposes is performed",
                    "allocate the Functions it exposes to a Component",
                    "find the deployable that serves it and record its Functions in `performs`")
        for f in funcs.values():
            pc = performer.get(f["name"])
            for st in f.get("steps") or []:
                iname = st.get("uses", "").partition(" / ")[0]
                i = ifaces.get(iname)
                if not (i and pc and iname in host) or host[iname] == pc:
                    continue
                if i.get("serves") != "System":
                    bad("A6", f"{f['name']} on {pc} uses {iname}, which serves {i.get('serves')}, not System")
    elif funcs:
        gaps.append("[A0] No Components yet: the model says what the System does, not how it is split.\n"
                    "      top-down:  allocate Functions and Data Objects once Requirements say what must change or scale apart\n"
                    "      bottom-up: record the deployables found in the code as Components")

    # ── Actor uses and Interfaces: the two directions meet here ──────────
    for a in actors.values():
        serving = [i for i in ifaces.values() if i.get("serves") == a["name"]]
        got = set().union(*[exposed(i) for i in serving]) if serving else set()
        need = set(a.get("uses", []))
        if not need and got:
            gap("N1", f"Actor {a['name']} has Interfaces but no `uses`",
                "state the Functions this Actor uses",
                "take them from what its Interfaces expose: " + ", ".join(sorted(got)[:3]) + ("…" if len(got) > 3 else ""))
        if not serving and need:
            gap("N2", f"Actor {a['name']} uses {len(need)} Function{'s' if len(need) != 1 else ''} but no Interface serves it",
                "add an Interface for this Actor, its binding chosen by the Actor's channel Requirement",
                "find the entry point this Actor uses in the code")
        for n in sorted(need - got) if serving else []:
            gap("N3", f"Actor {a['name']} uses {n}, but no Interface serving it exposes it",
                f"expose {n} on an Interface serving {a['name']}",
                f"check whether {a['name']} really needs it; if not, drop it from `uses`")
        for n in sorted(got - need) if need else []:
            gap("N4", f"An Interface exposes {n} to {a['name']}, who isn't recorded as using it",
                f"remove it from the Interface if {a['name']} doesn't need it",
                f"add it to {a['name']}'s `uses`")

    # ── System Interfaces: every caller is a Component of this System, so the
    #    uses steps are all in the model and can be checked against exposes ──
    used = {st["uses"] for f in funcs.values() for st in f.get("steps") or [] if "uses" in st}
    for i in ifaces.values():
        if i.get("serves") != "System":
            continue
        for n in sorted(exposed(i)):
            if f"{i['name']} / {n}" not in used:
                gap("N5", f"{i['name']} exposes {n} to the System's Components, but no Function uses it",
                    f"remove {n} from the Interface, or add the Function that needs it",
                    f"find the caller in the code; if none, {n} is exposed by accident")

    # ── Rationale: why a Component or Interface exists ─────────────────────
    for x in list(comps.values()) + list(ifaces.values()):
        if not x.get("rationale"):
            kind = "Component" if x["name"] in comps else "Interface"
            gap("W1", f"{kind} {x['name']} has no rationale",
                "it should not exist yet — derive it from a need, Requirement or Guardrail",
                "state the Requirement or Guardrail that explains why the code has it")

    # ── Bundles (v0.7, Section 3.6): references within reach, and what binds each element ──
    lib = library or {}
    file_bundles = {}
    for b in model.get("Bundle") or []:
        if b["name"] in file_bundles:
            bad("R11", f"Bundle {b['name']} is defined twice: Bundle names are unique")
        file_bundles[b["name"]] = b
        if b["name"] in lib and lib[b["name"]] != b:
            bad("R11", f"Bundle {b['name']} is defined in the model and in the library: Bundle names are unique everywhere")
    reach = {**lib, **file_bundles}

    def members(b, field):
        return b.get(field) or []

    def is_global(b):
        return any(isinstance(m, dict) for f in ("requirements", "guardrails") for m in members(b, f))

    def unresolved(kind_of, name, holder):
        if library is None:
            gap("R11", f"{holder}: {kind_of} {name} is not defined in the model and no Bundle library is loaded, so it can't be checked",
                f"define {name} in this model, or name the library with --bundles",
                f"check {name} exists in the library the code's rules came from")
        else:
            bad("R11", f"{holder}: {kind_of} {name} is neither a Bundle of this System nor a global Bundle")

    for b in file_bundles.values():
        forms = {isinstance(m, dict) for f in ("requirements", "guardrails") for m in members(b, f)}
        if len(forms) > 1:
            bad("R11", f"Bundle {b['name']} mixes member names and inline definitions: a System Bundle names its System's own "
                       f"Requirements and Guardrails, a global Bundle holds its own inline")
        for field, pool, kind in (("requirements", own_req, "Requirement"), ("guardrails", own_grd, "Guardrail")):
            seen = set()
            for m in members(b, field):
                n = m["name"] if isinstance(m, dict) else m
                if n in seen:
                    bad("R11", f"Bundle {b['name']} lists {kind} {n} twice")
                seen.add(n)
                if not isinstance(m, dict) and n not in pool:
                    bad("R11", f"Bundle {b['name']} lists {kind} {n}, which is not a {kind} of this System")
        for inc in b.get("bundles") or []:
            if inc not in reach:
                unresolved("included Bundle", inc, f"Bundle {b['name']}")
            elif is_global(b) and not is_global(reach[inc]) and inc in file_bundles:
                bad("R11", f"Bundle {b['name']} is global but includes {inc}, a System Bundle: a global Bundle includes only global Bundles")

    def includes_of(name):
        return (reach.get(name) or {}).get("bundles") or []

    for name in file_bundles:
        stack, seen = list(includes_of(name)), set()
        while stack:
            n = stack.pop()
            if n == name:
                bad("R11", f"Bundle {name} includes itself")
                break
            if n in seen:
                continue
            seen.add(n)
            stack.extend(includes_of(n))

    # Every element, keyed (type, name), with what it lists itself.
    els = {("System", S["name"]): S} if S.get("name") else {}
    for typ, items in (("Function", funcs.values()), ("DataObject", S.get("dataObjects", [])), ("Event", S.get("events", [])),
                       ("Actor", actors.values()), ("Component", comps.values()), ("Interface", ifaces.values())):
        for e in items:
            els[(typ, e["name"])] = e
    for (typ, name), e in els.items():
        for b in e.get("bundles") or []:
            if b not in reach:
                unresolved("Bundle", b, f"{typ} {name}")

    def expand(bname, path=()):
        """Everything a Bundle applies, with the path it was reached by."""
        b = reach.get(bname)
        if b is None or bname in path:
            return
        here = path + (bname,)
        for kind, field, pool in (("Requirement", "requirements", own_req), ("Guardrail", "guardrails", own_grd)):
            for m in members(b, field):
                if isinstance(m, dict):
                    yield (kind, bname, m["name"]), f"{bname} \u203a {m['name']}", m.get("status", "active"), " \u2192 ".join(here)
                elif m in pool:
                    yield (kind, None, m), m, pool[m].get("status", "active"), " \u2192 ".join(here)
        for inc in b.get("bundles") or []:
            yield from expand(inc, here)

    def own_set(e):
        out = {}  # key -> [display, status, provenance list]

        def put(key, display, status, prov):
            ent = out.setdefault(key, [display, status, []])
            if prov not in ent[2]:
                ent[2].append(prov)
        for kind, listed, pool in (("Requirement", e.get("requirements"), own_req), ("Guardrail", e.get("guardrails"), own_grd)):
            for n in listed or []:
                if n in pool:
                    put((kind, None, n), n, pool[n].get("status", "active"), "direct")
        for bn in e.get("bundles") or []:
            for key, display, status, path in expand(bn):
                put(key, display, status, f"via {path}")
        return out

    owns_ = {k: own_set(e) for k, e in els.items()}
    contained = {}  # element key -> the Component key that contains it
    for cname, c in comps.items():
        for field, typ in (("performs", "Function"), ("owns", "DataObject"), ("produces", "Event")):
            for n in c.get(field) or []:
                contained.setdefault((typ, n), ("Component", cname))
    for iname, i in ifaces.items():
        for n in exposed(i):
            host = contained.get(("Function", n))
            if host:
                contained.setdefault(("Interface", iname), host)
                break
    sys_key = ("System", S["name"])
    for key in els:
        eff = {}

        def merge(src, label):
            for k, (display, status, provs) in src.items():
                ent = eff.setdefault(k, [display, status, []])
                for p in provs:
                    q = label if p == "direct" and label else (f"{label}, {p}" if label else p)
                    if q not in ent[2]:
                        ent[2].append(q)
        merge(owns_[key], "")
        guard = lambda src: {k: v for k, v in src.items() if k[0] == "Guardrail"}
        if sys_key in owns_ and key != sys_key:
            merge(guard(owns_[sys_key]), f"inherited from {S['name']}")
        host = contained.get(key)
        if host and host in owns_ and host != key:
            merge(guard(owns_[host]), f"inherited from {host[1]}")
        if key[0] == "Interface":
            a = els[key].get("serves")
            if ("Actor", a) in owns_:
                merge(owns_[("Actor", a)], f"from Actor {a}")
        typ, name = key
        if effective is not None:
            effective[key] = [
                (kind, display, status, provs, (next((m for m in members(reach[home], f"{kind.lower()}s") if m["name"] == n), {})
                                                if home else (own_req if kind == "Requirement" else own_grd)[n]).get("description", ""))
                for (kind, home, n), (display, status, provs) in sorted(eff.items(), key=lambda kv: (kv[0][0], kv[1][0]))]
        for (kind, home, n), (display, status, provs) in sorted(eff.items(), key=lambda kv: kv[1][0]):
            if status == "deprecated":
                gap("G1", f"{kind} {display} is deprecated but still binds {typ} {name} ({'; '.join(provs)})",
                    f"replace {display} with its successor or remove the reference",
                    f"confirm nothing in the code still relies on {display}, then stop referencing it")
            if "direct" in provs and len(provs) > 1:
                gap("G2", f"{typ} {name} lists {kind} {display}, which already binds it ({'; '.join(p for p in provs if p != 'direct')})",
                    f"drop the direct reference to {display} from {name}",
                    f"drop the direct reference to {display} from {name}; its effective set already holds it")

    return contradictions, gaps


def load_library(directory):
    """The global Bundles in every YAML file under `directory`, by name. None when there is no such directory."""
    if not directory or not os.path.isdir(directory):
        return None
    library = {}
    for path in sorted(glob.glob(os.path.join(directory, "*.yaml")) + glob.glob(os.path.join(directory, "*.yml"))):
        with open(path) as f:
            doc = yaml.safe_load(f) or {}
        for b in doc.get("Bundle") or []:
            library.setdefault(b["name"], b)
    return library


def show_binds(names, effective, note=""):
    """Prints the effective set of every element with one of these names. Returns the names no element has."""
    missing = []
    for name in dict.fromkeys(names):
        keys = [k for k in effective if k[1] == name]
        if not keys:
            missing.append(name)
        for key in keys:
            print(f"{key[0]} {name}{note}")
            for kind, display, status, provs, description in effective[key]:
                print(f"  {kind}: {display}{' [deprecated]' if status == 'deprecated' else ''} ({'; '.join(provs)})")
                if description:
                    print(f"      {' '.join(description.split())}")
            if not effective[key]:
                print("  nothing binds it")
    return missing


# ── Scope and plans (the engine's scope_change and check_plan; keep engine/nodejs/src/core/plan.ts in step) ──

def elements_of(model):
    """Every element of the model's System, as {name: (type, element)}. A name is unique within a System."""
    S = model.get("System") or {}
    S = S[0] if isinstance(S, list) else S
    out = {S["name"]: ("System", S)} if S.get("name") else {}
    for typ, items in (("Actor", model.get("Actor")), ("DataObject", S.get("dataObjects")), ("Event", S.get("events")),
                       ("Function", S.get("functions")), ("Interface", S.get("interfaces")), ("Component", S.get("components"))):
        for e in items or []:
            out.setdefault(e["name"], (typ, e))
    return out


def affected_by(elements, touched):
    """What a change to the touched elements can disturb, one step away: {name: [why, ...]}."""
    out = {}

    def put(name, why):
        if name not in touched and name in elements and why not in out.setdefault(name, []):
            out[name].append(why)

    def texts(v):
        if isinstance(v, str):
            yield v
        for x in v.values() if isinstance(v, dict) else v if isinstance(v, list) else ():
            yield from texts(x)

    for name, (typ, e) in elements.items():
        if typ == "Function":
            effects = [x for a in (e.get("alternatives") or {}).values() if isinstance(a, dict) for x in a.get("effects") or []]
            for step in list(e.get("steps") or []) + effects:
                for verb in ("calls", "uses", "consumes", "produces", "reads", "modifies"):
                    target = str(step.get(verb) or "")
                    for t in {target, *(x.strip() for x in target.split("/", 1))} if verb == "uses" else {target}:
                        if t in touched:
                            put(name, f"{verb} {t}")
        elif typ == "Interface":
            exposes = e.get("exposes") or []
            for f in exposes:
                if f in touched:
                    put(name, f"exposes {f}")
            for t in touched:
                if elements.get(t, ("",))[0] == "DataObject" and isinstance(exposes, dict) and any(
                        re.search(rf"(?<!\w){re.escape(t)}(?!\w)", x) for x in texts(list(exposes.values()))):
                    put(name, f"its contract names {t}")
        elif typ == "Component" and name in touched:
            for field in ("performs", "owns", "produces"):
                for n in e.get(field) or []:
                    put(n, f"contained in {name}")
    return out


ELEMENT = re.compile(r"[-*] (System|Component|Interface|Function|Event|Data Object|Actor) `([^`]+)`(?: \((new|removed)\))?\s*(?::|$)")
RULE = re.compile(r"(Requirement|Guardrail) `([^`]+)`(?: \((new|removed)\))?$")


def read_plan(directory):
    """Reads an OpenSpec change into (plan, findings). The plan has the shape the engine's check_plan takes;
    the findings are the lines that do not follow the format presets/contour.yaml asks for."""
    plan = {"touched": [], "affected": [], "rules": [], "specs": [], "changesRecord": False}
    findings = []

    def lines(path):
        """Each line outside a fenced block."""
        fenced = False
        with open(path, encoding="utf-8") as f:
            for line in f:
                if line.lstrip().startswith("```"):
                    fenced = not fenced
                elif not fenced:
                    yield line.rstrip()

    def item(name, mark, **more):
        return {"name": name, **more, **({"mark": mark} if mark else {})}

    inside = found = False
    part = None
    change = []
    for line in lines(os.path.join(directory, "proposal.md")):
        if line.startswith("## "):
            inside = line[3:].strip().lower() == "contour record"
            found = found or inside
            continue
        if not inside or not line.strip():
            continue
        uuid = re.search(r"Change Set `([0-9a-fA-F-]{36})`", line)
        if uuid:
            plan["changeSetId"] = uuid[1].lower()
        head = re.match(r"(?:\*\*|#{3,} )(Touched|Affected|Binding rules|Record change)\b[:*]*\s*(.*)$", line, re.I)
        if head:
            part, line = head[1].lower(), head[2]
            if not line:
                continue
        if part in ("touched", "affected") and re.match(r"[-*] ", line):
            m = ELEMENT.match(line)
            if m:
                plan[part].append(item(m[2], m[3], elementType=m[1].replace(" ", "")))
            elif not re.match(r"[-*] None\b", line):
                findings.append(f"Cannot read this {part} element; write \"- <Type> `<Name>`: why\", one per line: {line}")
        elif part == "binding rules" and line.startswith("|"):
            cells = [c.strip() for c in line.strip().strip("|").split("|")]
            if cells[0].lower() == "rule" or not cells[0].strip("-: "):
                continue
            m = RULE.match(cells[0])
            binds = re.findall(r"`([^`]+)`", cells[1]) if len(cells) > 1 else []
            if not m or not (binds or (len(cells) > 1 and cells[1].lower() == "all")):
                findings.append(f"Cannot read this binding rule; write \"| <Kind> `<Name>` | `<Element>`, ... or all | where from |\": {line}")
                continue
            plan["rules"].append(item(m[2], m[3], kind=m[1], **({"binds": binds} if binds else {})))
        elif part == "record change":
            change.append(line)
    if not found:
        findings.append("proposal.md has no \"## Contour record\" section.")
    # A record change in a fenced block leaves no line here, so only an explicit None means no change.
    plan["changesRecord"] = found and not (change and re.match(r"[-*]?\s*None\b", change[0], re.I))

    for path in sorted(glob.glob(os.path.join(directory, "specs", "**", "spec.md"), recursive=True)):
        counted = False  # only ADDED and MODIFIED requirements describe behavior that will exist
        current = None
        for line in lines(path):
            if line.startswith("## "):
                counted, current = bool(re.match(r"## (ADDED|MODIFIED) Requirements", line, re.I)), None
            elif counted and line.startswith("### Requirement:"):
                current = {"requirement": line.split(":", 1)[1].strip()}
                plan["specs"].append(current)
            elif line.startswith("#### "):
                current = None
            elif current is not None and line.startswith("Contour:"):
                current["function"] = line.split(":", 1)[1].strip().strip("`")
    return plan, findings


def check_plan(plan, model, effective, library=None):
    """Holds a plan against the record: {problems, pending, notListed}, as the engine's check_plan reports them."""
    problems, pending = [], []
    elements = elements_of(model)
    listed = {e["name"]: e for e in plan["affected"] + plan["touched"]}
    if not plan["touched"]:
        problems.append("The plan touches no element.")
    present = []
    for n, e in listed.items():
        typ, mark = elements.get(n, (None,))[0], e.get("mark")
        want = e.get("elementType")
        if typ and want and typ != want:
            problems.append(f"'{n}' is a {typ} in the record, not a {want}.")
        elif typ and mark == "removed":
            pending.append(f"{typ} '{n}' is still in the record.")
        elif typ:
            present.append(n)
        elif mark == "new":
            pending.append(f"{want or 'Element'} '{n}' is not in the record yet.")
        elif mark != "removed":
            problems.append(f"The record has no {want or 'element'} named '{n}'.")

    binding = {n: {(r[0], r[1]): r[3] for r in effective.get((elements[n][0], n), [])} for n in present}
    defined = {(kind, d["name"]) for kind in ("Requirement", "Guardrail") for d in model.get(kind) or []}
    for b in [*(library or {}).values(), *(model.get("Bundle") or [])]:
        for kind, field in (("Requirement", "requirements"), ("Guardrail", "guardrails")):
            defined |= {(kind, f"{b['name']} \u203a {m['name']}") for m in b.get(field) or [] if isinstance(m, dict)}
    claimed = set()
    for r in plan["rules"]:
        key, label, mark = (r["kind"], r["name"]), f"{r['kind']} '{r['name']}'", r.get("mark")
        if key not in defined:
            if mark == "new":
                pending.append(f"{label} is not in the record yet.")
            elif mark != "removed":
                problems.append(f"The record has no {r['kind']} named '{r['name']}'.")
        for n in r.get("binds") or listed:
            if n not in listed:
                problems.append(f"{label} is said to bind '{n}', which the plan lists as neither touched nor affected.")
                continue
            claimed.add((key, n))
            if n not in binding or key not in defined:
                continue
            binds = key in binding[n]
            if mark == "removed" and binds:
                pending.append(f"{label} still binds '{n}'.")
            elif mark == "new" and not binds:
                pending.append(f"{label} does not bind '{n}' yet.")
            elif not mark and not binds:
                problems.append(f"{label} does not bind '{n}'.")
    for n, rules in binding.items():
        for key, provs in rules.items():
            if (key, n) not in claimed:
                problems.append(f"{key[0]} '{key[1]}' binds '{n}' ({'; '.join(provs)}), but the plan does not say so.")

    for s in plan["specs"]:
        label, f = f"Spec requirement '{s['requirement']}'", s.get("function")
        here = listed.get(f, {})
        typ = elements.get(f, (None,))[0] or here.get("elementType")
        if not f:
            problems.append(f"{label} names no Contour Function.")
        elif typ and typ != "Function":
            problems.append(f"{label} names '{f}', which is a {typ}, not a Function.")
        elif not typ and not here.get("mark"):
            problems.append(f"{label} names Function '{f}', which is not in the record.")
        elif f not in listed:
            problems.append(f"{label} details '{f}', which the plan lists as neither touched nor affected.")

    touched = {e["name"] for e in plan["touched"]} & set(present)
    missed = [{"name": n, "elementType": elements[n][0], "because": why}
              for n, why in affected_by(elements, touched).items() if n not in listed]
    return {"problems": problems, "pending": pending, "notListed": missed}


def ask_engine(url, tool, arguments):
    """Calls one tool of a running contour-engine (stateless MCP over HTTP, JSON answers)."""
    request = urllib.request.Request(
        url, json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": arguments}}).encode(),
        {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"})
    with urllib.request.urlopen(request, timeout=60) as response:
        answer = json.load(response)
    if "error" in answer or answer["result"].get("isError"):
        raise ValueError(answer["error"]["message"] if "error" in answer else answer["result"]["content"][0]["text"])
    return json.loads(answer["result"]["content"][0]["text"])


def report_plan(directory, report, committed):
    """Prints what was found. Returns whether the plan agrees with the record."""
    problems = report["problems"] + (report["pending"] if committed else [])
    print(f"Plan {directory}")
    for x in problems:
        print(f"  PROBLEM {x}")
    for x in [] if committed else report["pending"]:
        print(f"  PENDING {x}")
    for e in report["notListed"]:
        print(f"  LOOK AT {e['elementType']} {e['name']} ({'; '.join(e['because'])}): the plan does not list it")
    print(f"  {len(problems)} problem(s), {0 if committed else len(report['pending'])} pending, {len(report['notListed'])} to look at")
    return not problems


def main(argv):
    parser = argparse.ArgumentParser(prog="contour-check.py", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("model", nargs="?", metavar="MODEL.yaml", help="the record, unless --engine is given")
    parser.add_argument("--bundles", metavar="DIR", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "bundles"),
                        help="the library of global Bundles")
    parser.add_argument("--no-library", action="store_true", help="read no global Bundles")
    parser.add_argument("--binds", metavar="NAME", action="append", default=[], help="list what binds an element")
    parser.add_argument("--scope", metavar="NAME", action="append", default=[], help="list what a change to an element can disturb, and what binds it all")
    parser.add_argument("--plan", metavar="DIR", action="append", default=[], help="check an OpenSpec change against the record")
    parser.add_argument("--committed", action="store_true", help="with --plan: require the record change to be in")
    parser.add_argument("--engine", metavar="URL", help="with --plan: use the record in a running contour-engine, e.g. http://localhost:8000/mcp")
    parser.add_argument("--system", metavar="NAME", help="with --engine: the System's name")
    a = parser.parse_args(argv[1:])
    if bool(a.model) == bool(a.engine):
        parser.error("give either MODEL.yaml or --engine")
    if a.engine and (not a.plan or not a.system or a.binds or a.scope):
        parser.error("--engine needs --system and --plan, and takes no --binds or --scope")
    if a.committed and not a.plan:
        parser.error("--committed needs --plan")
    if (a.binds or a.scope) and a.plan:
        parser.error("--plan cannot be combined with --binds or --scope")
    for directory in a.plan:
        if not os.path.isfile(os.path.join(directory, "proposal.md")):
            parser.error(f"{directory} has no proposal.md")

    if a.engine:
        try:
            found = ask_engine(a.engine, "search_specifications", {"exactName": a.system, "elementType": "System"})["items"]
            if len(found) != 1:
                print(f"The engine has {len(found)} Systems named {a.system}", file=sys.stderr)
                return 2
            agree = True
            for directory in a.plan:
                plan, findings = read_plan(directory)
                answer = ask_engine(a.engine, "check_plan", {"systemId": found[0]["id"], **plan})
                if answer["outcome"] != "Checked":
                    answer = {"problems": [f"{answer['outcome']}: {answer.get('detail', '')}"], "pending": [], "notListed": []}
                answer["problems"] = findings + answer["problems"]
                agree = report_plan(directory, answer, a.committed) and agree
            return 0 if agree else 1
        except (OSError, ValueError, KeyError) as e:
            print(f"The engine at {a.engine} could not answer: {e}", file=sys.stderr)
            return 2

    library = None if a.no_library else load_library(a.bundles)
    with open(a.model) as f:
        model = yaml.safe_load(f)
    effective = {}
    contradictions, gaps = check(model, library, effective)
    if not (a.binds or a.scope or a.plan):
        for c in contradictions:
            print("CONTRADICTION", c)
        for g in gaps:
            print("GAP", g)
        print(f"{len(contradictions)} contradiction(s), {len(gaps)} gap(s)")
        return 1 if contradictions else 0

    agree, missing = True, []
    if a.scope:
        affected = affected_by(elements_of(model), set(a.scope))
        print("TOUCHED")
        missing += show_binds(a.scope, effective)
        print("AFFECTED")
        for name, why in affected.items():
            show_binds([name], effective, f" ({'; '.join(why)})")
    missing += show_binds(a.binds, effective)
    for directory in a.plan:
        plan, findings = read_plan(directory)
        report = check_plan(plan, model, effective, library)
        report["problems"] = findings + report["problems"]
        agree = report_plan(directory, report, a.committed) and agree
    for name in missing:
        print(f"No element is named {name}", file=sys.stderr)
    for x in contradictions + gaps:
        if x.startswith("[R11]"):
            print(f"INCOMPLETE {x}", file=sys.stderr)
    if contradictions:
        print(f"The model has {len(contradictions)} contradiction(s), so this may be wrong; check the model alone first",
              file=sys.stderr)
    return 2 if missing else 1 if contradictions or not agree else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
