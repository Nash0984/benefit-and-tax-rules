#!/usr/bin/env python3
"""Generate programs.json, jurisdictions.json, and facts.json from rules/.

    python3 catalogs/generate-catalogs.py            writes the three files
    python3 catalogs/generate-catalogs.py --check    writes nothing, and exits 1 when a file differs from what rules/ gives
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

VALID_UNITS = frozenset({
    "cents", "percent", "count", "days", "months",
    "bool", "code", "text", "date", "json",
})

SUB_STATE_GEO = {
    "CHI": {"geoLevel": "municipality", "state": "IL", "placeFips": "1714000", "countyFips": "17031"},
    "COOK": {"geoLevel": "county_fips", "state": "IL", "countyFips": "17031"},
    "NYC": {"geoLevel": "municipality", "state": "NY", "placeFips": "3651000", "countyFips": ["36005", "36047", "36061", "36081", "36085"]},
    "PHL": {"geoLevel": "municipality", "state": "PA", "placeFips": "4260000", "countyFips": "42101"},
}


def collect_facts(node, out: set[str]) -> None:
    if isinstance(node, list):
        for item in node:
            collect_facts(item, out)
    elif isinstance(node, dict):
        if isinstance(node.get("fact"), str):
            out.add(node["fact"])
        for v in node.values():
            collect_facts(v, out)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Generate the catalogs from the rule files.')
    parser.add_argument('--check', action='store_true', help='write nothing; exit 1 when a catalog is out of date')
    parser.add_argument('--root', type=Path, default=ROOT)
    args = parser.parse_args(argv)
    root = args.root.resolve()
    programs: dict[str, dict] = {}
    jurisdictions: dict[str, dict] = {}
    facts: dict[str, dict] = {}

    for path in sorted(root.glob("rules/*/*/*.json")):
        rec = json.loads(path.read_text(encoding="utf-8"))
        prog = rec.get("program")
        juris = rec.get("jurisdiction")
        rid = rec.get("id")
        if prog:
            entry = programs.setdefault(prog, {"id": prog, "ruleCount": 0, "jurisdictions": set()})
            entry["ruleCount"] += 1
            if juris:
                entry["jurisdictions"].add(juris)
        if juris:
            entry = jurisdictions.setdefault(juris, {"id": juris, "ruleCount": 0, "programs": set()})
            entry["ruleCount"] += 1
            if prog:
                entry["programs"].add(prog)

        fact_units: dict[str, set[str]] = defaultdict(set)
        for inp in rec.get("inputs") or []:
            f = inp.get("fact")
            u = inp.get("unit")
            if isinstance(f, str):
                if isinstance(u, str) and u in VALID_UNITS:
                    fact_units[f].add(u)
                else:
                    raise ValueError(f"{path}: input {f!r} has invalid unit {u!r}")
        for v in rec.get("versions") or []:
            used: set[str] = set()
            collect_facts(v.get("logic"), used)
            for f in used:
                fact_units.setdefault(f, set())

        for f, units in fact_units.items():
            entry = facts.setdefault(f, {"id": f, "units": set(), "programs": set(), "ruleCount": 0})
            entry["units"].update(units)
            if prog:
                entry["programs"].add(prog)
            entry["ruleCount"] += 1

    prog_list = [
        {"id": v["id"], "ruleCount": v["ruleCount"], "jurisdictions": sorted(v["jurisdictions"])}
        for _, v in sorted(programs.items())
    ]
    juris_list = []
    for _, v in sorted(jurisdictions.items()):
        jid = v["id"]
        geo = SUB_STATE_GEO.get(jid) or ({"geoLevel": "federal"} if jid == "US" else {"geoLevel": "state"})
        juris_list.append({
            "id": jid,
            **geo,
            "ruleCount": v["ruleCount"],
            "programs": sorted(v["programs"]),
        })
    fact_list = []
    for _, v in sorted(facts.items()):
        if len(v["units"]) != 1:
            raise ValueError(f"Fact {v['id']!r} must have exactly 1 valid unit, found {sorted(v['units'])!r}")
        item = {
            "id": v["id"],
            "unit": sorted(v["units"])[0],
            "programs": sorted(v["programs"]),
            "ruleCount": v["ruleCount"],
        }
        fact_list.append(item)

    stale = []
    for name, entries in (("programs", prog_list), ("jurisdictions", juris_list), ("facts", fact_list)):
        path = root / "catalogs" / f"{name}.json"
        text = json.dumps({"format": "catalog/1", "count": len(entries), name: entries}, indent=2) + "\n"
        if not args.check:
            path.write_text(text, encoding="utf-8")
        elif not path.exists() or path.read_text(encoding="utf-8") != text:
            stale.append(path.relative_to(root).as_posix())
    if stale:
        print(f"Out of date: {', '.join(stale)}. Run python3 catalogs/generate-catalogs.py and commit the result.", file=sys.stderr)
        return 1
    done = "match the rule files" if args.check else "generated"
    print(f"Catalogs {done}: {len(prog_list)} programs, {len(juris_list)} jurisdictions, {len(fact_list)} facts.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
