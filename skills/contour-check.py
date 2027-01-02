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

Since v0.7 a model may name Bundles (Section 3.6). The global Bundles it names live in a library
of YAML files (`bundles/` beside this script's repository, or --bundles DIR); with the library the
checker resolves them, expands what they include, and works out what binds each element. Without
one (--no-library, or no such directory) a Bundle name the model does not define itself cannot be
checked, and is reported as a gap rather than guessed at.

--binds lists what binds an element instead of checking the model: every Requirement and Guardrail in
its effective set (Section 3.6), and where each comes from. A name that several elements share, such as
a Function and an Event, lists them all.

Exit status 1 when there are contradictions, 0 otherwise; 2 when the command or a --binds name is wrong.
"""
import glob
import os
import sys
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


def show_binds(names, effective):
    """Prints the effective set of every element with one of these names. Returns the names no element has."""
    missing = []
    for name in dict.fromkeys(names):
        keys = [k for k in effective if k[1] == name]
        if not keys:
            missing.append(name)
        for key in keys:
            print(f"{key[0]} {name}")
            for kind, display, status, provs, description in effective[key]:
                print(f"  {kind}: {display}{' [deprecated]' if status == 'deprecated' else ''} ({'; '.join(provs)})")
                if description:
                    print(f"      {' '.join(description.split())}")
            if not effective[key]:
                print("  nothing binds it")
    return missing


def main(argv):
    args = argv[1:]
    binds = []
    while "--binds" in args:
        i = args.index("--binds")
        if i + 1 >= len(args):
            print(__doc__)
            return 2
        binds.append(args[i + 1])
        del args[i:i + 2]
    directory = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "bundles")
    if "--no-library" in args:
        args.remove("--no-library")
        directory = None
    if "--bundles" in args:
        i = args.index("--bundles")
        if i + 1 >= len(args):
            print(__doc__)
            return 2
        directory = args[i + 1]
        del args[i:i + 2]
    if len(args) != 1:
        print(__doc__)
        return 2
    with open(args[0]) as f:
        effective = {}
        contradictions, gaps = check(yaml.safe_load(f), load_library(directory), effective)
    if binds:
        missing = show_binds(binds, effective)
        for name in missing:
            print(f"No element is named {name}", file=sys.stderr)
        unresolved = [x for x in contradictions + gaps if x.startswith("[R11]")]
        for x in unresolved:
            print(f"INCOMPLETE {x}", file=sys.stderr)
        if contradictions:
            print(f"The model has {len(contradictions)} contradiction(s), so this may be wrong; run the check without --binds",
                  file=sys.stderr)
        return 2 if missing else 1 if contradictions else 0
    for c in contradictions:
        print("CONTRADICTION", c)
    for g in gaps:
        print("GAP", g)
    print(f"{len(contradictions)} contradiction(s), {len(gaps)} gap(s)")
    return 1 if contradictions else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
