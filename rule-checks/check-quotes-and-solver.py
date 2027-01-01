#!/usr/bin/env python3
"""Publish-time validation and native Z3 contradiction checker for rule-record/1 files.

Run against a directory of rule-record/1 JSON files:
    .pythonlibs/bin/python rule-checks/check-quotes-and-solver.py <rules_dir> [--schema <schema.json>] [--jurisdiction-hierarchy <map.json>] [--json]

Checks:
1. Optional JSON Schema 2020-12 validation when --schema is provided.
2. Required rule-record/1 structure, IDs unique across every jurisdiction (the engine finds a rule by id alone),
   and non-overlapping active dates.
3. Standard Rules-as-Code legal citation check on every active version, plus SHA-256 verification of every quote. A quote
   without its hash is counted apart, never as verified (rule-checks/check-rule-coverage.js keeps that count from rising).
4. Reference integrity across ref, lookup table, and lookupAddl addl targets (flags underscore/hyphen drift).
5. Native Python Z3 checks, on the day a version starts and on every later day a rule it reads changes:
   - Every formula and table translates, also one that gives a figure.
   - Detects same-priority `cases` contradictions (two conditions simultaneously satisfiable with different outputs).
   - Detects always-true or always-false boolean `expr` rules (dead/contradictory logic).
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import sys
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator
import z3


def is_valid_date(value: Any) -> bool:
    if not isinstance(value, str) or len(value) != 10:
        return False
    try:
        dt.date.fromisoformat(value)
        return True
    except ValueError:
        return False


def normalize_id(rule_id: str) -> str:
    return rule_id.replace("_", "-")


def collect_refs(node: Any, refs: set[str]) -> None:
    if isinstance(node, list):
        for item in node:
            collect_refs(item, refs)
        return
    if not isinstance(node, dict):
        return
    if "ref" in node and isinstance(node["ref"], str):
        refs.add(node["ref"])
    if node.get("op") == "lookup" and isinstance(node.get("table"), str):
        refs.add(node["table"])
    if node.get("op") == "lookupAddl":
        if isinstance(node.get("table"), str):
            refs.add(node["table"])
        if isinstance(node.get("addl"), str):
            refs.add(node["addl"])
    if node.get("op") == "brackets" and isinstance(node.get("schedule"), str):
        refs.add(node["schedule"])
    for value in node.values():
        collect_refs(value, refs)


def rules_read(record: dict[str, Any], rules_by_id: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    """Every rule that `record` reads, directly or through another rule."""
    seen: set[str] = set()
    todo = [record]
    while todo:
        found: set[str] = set()
        for version in todo.pop().get("versions") or []:
            collect_refs(version.get("logic") or {}, found)
        for rid in found - seen:
            seen.add(rid)
            if rid in rules_by_id:
                todo.append(rules_by_id[rid])
    return [rules_by_id[rid] for rid in sorted(seen) if rid in rules_by_id]


def days_to_prove(version: dict[str, Any], read: list[dict[str, Any]]) -> list[str]:
    """The day the version starts, and each later day in its period on which a rule it reads starts a new version."""
    start, end = version["effective"]["from"], version["effective"].get("to") or "9999-12-31"
    changes = {
        v["effective"]["from"]
        for rule in read
        for v in rule.get("versions") or []
        if v.get("status") == "active" and start < v["effective"]["from"] <= end
    }
    return [start, *sorted(changes)]


class NotInForce(ValueError):
    """A rule that is read has no version on the day. The engine refuses to answer then, so there is nothing to prove."""


class Z3RuleBuilder:
    def __init__(self, rules_by_id: dict[str, dict[str, Any]], normalized_map: dict[str, dict[str, Any]], effective_on: str):
        self.rules_by_id = rules_by_id
        self.normalized_map = normalized_map
        self.effective_on = effective_on
        self.facts: dict[str, Any] = {}
        self.fact_hints: dict[str, str] = {}
        self.strings: dict[str, int] = {}
        self.active_stack: set[str] = set()

    def register_inputs(self, record: dict[str, Any]) -> None:
        for inp in record.get("inputs") or []:
            fact = inp.get("fact")
            unit = inp.get("unit")
            if isinstance(fact, str) and isinstance(unit, str):
                if unit == "bool":
                    self.fact_hints[fact] = "bool"
                elif unit in {"cents", "count", "days", "months"}:
                    self.fact_hints[fact] = "int"
                elif unit == "percent":
                    self.fact_hints[fact] = "real"

    def _string_code(self, value: str) -> z3.ArithRef:
        if value not in self.strings:
            self.strings[value] = len(self.strings) + 1
        return z3.IntVal(self.strings[value])

    def _fact(self, name: str, expected: str | None = None) -> Any:
        if name in self.facts:
            return self.facts[name]
        kind = expected or self.fact_hints.get(name) or "int"
        if kind == "bool":
            var = z3.Bool(f"fact_{name}")
        elif kind == "real":
            var = z3.Real(f"fact_{name}")
        else:
            var = z3.Int(f"fact_{name}")
        self.facts[name] = var
        return var

    def _div_round(self, n: int, d: int, mode: str) -> int:
        q, r = divmod(abs(n), abs(d))
        negative = (n < 0) != (d < 0)
        if r:
            if mode == "floor":
                q += 1 if negative else 0
            elif mode == "ceil":
                q += 0 if negative else 1
            elif r * 2 >= abs(d):
                q += 1
        return -q if negative else q

    def _active_version(self, record: dict[str, Any], on_day: str | None = None) -> dict[str, Any] | None:
        day = on_day or self.effective_on
        matches = []
        for v in record.get("versions", []):
            if v.get("status") != "active":
                continue
            eff = v.get("effective") or {}
            start = eff.get("from")
            end = eff.get("to")
            if is_valid_date(start) and start <= day and (end is None or (is_valid_date(end) and end >= day)):
                matches.append(v)
        if len(matches) > 1:
            raise ValueError(f"{record.get('id')} has {len(matches)} overlapping active versions on {day}")
        if matches:
            return matches[0]
        prior = sorted(
            [
                v for v in record.get("versions", [])
                if v.get("status") == "active"
                and "value" in v
                and v.get("uprating")
                and is_valid_date((v.get("effective") or {}).get("to"))
                and v["effective"]["to"] < day
            ],
            key=lambda item: item["effective"]["from"],
            reverse=True,
        )
        if prior:
            return {**prior[0], "_uprated": True}
        return None

    def _resolve_uprated_value(self, version: dict[str, Any], on_day: str | None = None) -> Any:
        if not version.get("_uprated") or not version.get("uprating"):
            return version["value"]
        day = on_day or self.effective_on
        up = version["uprating"]
        idx_rule = self._resolve(up["index"])
        if not idx_rule:
            raise ValueError(f"Unresolved uprating index rule {up['index']}")
        base_ver = self._active_version(idx_rule, up["base_date"])
        target_ver = self._active_version(idx_rule, day)
        if not base_ver or "value" not in base_ver or not target_ver or "value" not in target_ver:
            raise ValueError(f"Uprating index rule {up['index']} missing active value")
        base_scaled = round(float(base_ver["value"]) * 10_000)
        target_scaled = round(float(target_ver["value"]) * 10_000)
        step = int(up.get("rounding_step", 1))
        mode = up.get("rounding_mode", "half-up")
        val = version["value"]

        def scale_deep(node: Any) -> Any:
            if isinstance(node, (int, float)) and not isinstance(node, bool):
                return self._div_round(int(node) * target_scaled, base_scaled * step, mode) * step
            if isinstance(node, dict):
                return {
                    k: (scale_deep(v) if (isinstance(v, (int, float)) and not isinstance(v, bool)) or isinstance(v, dict) else v)
                    for k, v in node.items()
                }
            raise ValueError("Uprating requires numeric or numeric-map value")

        return scale_deep(val)

    def _resolve(self, rule_id: str) -> dict[str, Any] | None:
        return self.rules_by_id.get(rule_id)

    def _to_numeric_pair(self, a: Any, b: Any) -> tuple[Any, Any]:
        if z3.is_real(a) and z3.is_int(b):
            return a, z3.ToReal(b)
        if z3.is_int(a) and z3.is_real(b):
            return z3.ToReal(a), b
        return a, b

    def _table_chain(self, table: dict[str, Any], key: z3.ArithRef) -> Any:
        entries = sorted(((int(k), v) for k, v in table.items()), key=lambda kv: kv[0])
        out: Any = z3.IntVal(entries[-1][1]) if isinstance(entries[-1][1], int) else z3.RealVal(str(entries[-1][1]))
        for k, v in reversed(entries[:-1]):
            val = z3.IntVal(v) if isinstance(v, int) else z3.RealVal(str(v))
            val, out = self._to_numeric_pair(val, out)
            out = z3.If(key == k, val, out)
        return out

    def _table(self, rule_id: str, what: str) -> dict[str, Any]:
        target = self._resolve(rule_id)
        if not target:
            raise ValueError(f"Unresolved {what} {rule_id}")
        ver = self._active_version(target)
        if not ver:
            raise NotInForce(f"No active version for {rule_id} on {self.effective_on}")
        if not isinstance(ver.get("value"), dict):
            raise ValueError(f"{what.capitalize()} {rule_id} has no active map value")
        return self._resolve_uprated_value(ver)

    def _pct(self, amount: Any, rate: Any, mode: str, step: int) -> Any:
        scaled = rate * 10000 if z3.is_int(rate) else z3.ToInt(rate * 10000)
        num = amount * scaled
        denom = 1_000_000 * step
        if mode not in {"half-up", "floor", "ceil"}:
            raise ValueError(f"Unsupported pct rounding mode: {mode!r}")
        if mode == "floor":
            q = num / denom
        elif mode == "ceil":
            q = -((-num) / denom)
        else:
            q = z3.If(num >= 0, (2 * num + denom) / (2 * denom), -((-2 * num + denom) / (2 * denom)))
        return q * step

    def _brackets(self, node: dict[str, Any]) -> Any:
        """The tax on an amount from a bracket schedule: each slice times its rate, rounded, then added, as rule-book.js does."""
        schedule_id = node["schedule"]
        target = self._resolve(schedule_id) if isinstance(schedule_id, str) else None
        if not target:
            raise ValueError(f"Unresolved bracket schedule {schedule_id!r}")
        ver = self._active_version(target)
        if not ver:
            raise NotInForce(f"No active version for {schedule_id} on {self.effective_on}")
        schedule = self._resolve_uprated_value(ver)
        amount = self.expr(node["amount"], "int")
        mode, step = node.get("mode", "half-up"), int(node.get("step", 1))
        percent = 100 if node.get("rateUnit", "percent") == "decimal" else 1

        def tax(tiers: Any) -> Any:
            if not isinstance(tiers, list) or not tiers:
                raise ValueError(f"Bracket schedule {schedule_id} must be a non-empty list")
            total: Any = z3.IntVal(0)
            floor = 0
            for tier in tiers:
                upper = tier["upTo"] if "upTo" in tier else tier.get("upperLimit")
                if upper is not None and upper < floor:
                    raise ValueError(f"Bracket schedule {schedule_id} has upper limits that go down")
                top = amount if upper is None else z3.If(amount <= upper, amount, z3.IntVal(upper))
                part = z3.If(top > floor, top - floor, z3.IntVal(0))
                total = total + self._pct(part, z3.RealVal(str(tier["rate"] * percent)), mode, step)
                if upper is None:
                    break
                floor = upper
            return z3.If(amount <= 0, z3.IntVal(0), total)

        if not isinstance(schedule, dict):
            return tax(schedule)
        if "filingStatus" not in node:
            raise ValueError(f"Bracket schedule {schedule_id} needs a filingStatus")
        status = self.expr(node["filingStatus"])
        choices = [(self._string_code(name), tax(tiers)) for name, tiers in schedule.items()]
        out = choices[-1][1]
        for code, amount_of_tax in reversed(choices[:-1]):
            out = z3.If(status == code, amount_of_tax, out)
        return out

    def expr(self, node: Any, expected: str | None = None) -> Any:
        if isinstance(node, bool):
            return z3.BoolVal(node)
        if isinstance(node, int):
            return z3.IntVal(node)
        if isinstance(node, float):
            return z3.RealVal(str(node))
        if isinstance(node, str):
            return self._string_code(node)
        if not isinstance(node, dict):
            raise ValueError(f"Unsupported expression node: {node!r}")
        if "fact" in node:
            return self._fact(node["fact"], expected)
        if "ref" in node:
            rid = node["ref"]
            if rid in self.active_stack:
                raise ValueError(f"Cycle in rule reference {rid}")
            target = self._resolve(rid)
            if not target:
                raise ValueError(f"Unresolved rule reference {rid}")
            self.register_inputs(target)
            ver = self._active_version(target)
            if not ver:
                raise NotInForce(f"No active version for {rid} on {self.effective_on}")
            self.active_stack.add(rid)
            try:
                if "value" in ver and not isinstance(ver["value"], dict):
                    return self.expr(self._resolve_uprated_value(ver))
                if "logic" in ver and "expr" in ver["logic"]:
                    return self.expr(ver["logic"]["expr"])
                if "logic" in ver and "cases" in ver["logic"] and "default" in ver["logic"]:
                    logic_obj = ver["logic"]
                    hit_policy = logic_obj.get("hitPolicy")
                    if hit_policy not in {"FIRST", "UNIQUE", "COLLECT"}:
                        raise ValueError(f"Referenced decision table {rid} missing valid hitPolicy")
                    ordered = sorted(logic_obj["cases"], key=lambda item: int(item["priority"]))
                    if hit_policy == "COLLECT":
                        agg = logic_obj.get("aggregation") or "list"
                        if agg == "list":
                            raise ValueError(f"Referenced COLLECT list rule {rid} is not supported in scalar Z3")
                        compiled = [(self.expr(c["when"], "bool"), self.expr(c["then"])) for c in ordered]
                        fallback = self.expr(logic_obj["default"])
                        any_matched = compiled[0][0] if len(compiled) == 1 else z3.Or(*[w for w, _ in compiled])
                        if agg == "count":
                            total = z3.Sum([z3.If(w, 1, 0) for w, _ in compiled])
                            total, fallback = self._to_numeric_pair(total, fallback)
                            return z3.If(any_matched, total, fallback)
                        if agg == "sum":
                            total: Any = z3.IntVal(0)
                            for w, t in compiled:
                                zero: Any = z3.RealVal("0.0") if z3.is_real(t) else z3.IntVal(0)
                                term = z3.If(w, t, zero)
                                total, term = self._to_numeric_pair(total, term)
                                total = total + term
                            total, fallback = self._to_numeric_pair(total, fallback)
                            return z3.If(any_matched, total, fallback)
                        # min or max
                        has_match, best = compiled[0]
                        for w, t in compiled[1:]:
                            t_n, best_n = self._to_numeric_pair(t, best)
                            cond_cmp = t_n <= best_n if agg == "min" else t_n >= best_n
                            best = z3.If(w, z3.If(has_match, z3.If(cond_cmp, t_n, best_n), t_n), best_n)
                            has_match = z3.Or(has_match, w)
                        best, fallback = self._to_numeric_pair(best, fallback)
                        return z3.If(has_match, best, fallback)
                    acc = self.expr(logic_obj["default"])
                    for c in ordered:
                        w = self.expr(c["when"], "bool")
                        t = self.expr(c["then"])
                        t, acc = self._to_numeric_pair(t, acc)
                        acc = z3.If(w, t, acc)
                    return acc
                raise ValueError(f"Unsupported referenced rule {rid}")
            finally:
                self.active_stack.discard(rid)
        if "field" in node and isinstance(node["field"], dict) and "ref" in node["field"]:
            resolved_map = self._table(node["field"]["ref"], "rule reference")
            if node["key"] not in resolved_map:
                raise ValueError(f"Rule {node['field']['ref']} has no field {node['key']!r}")
            return self.expr(resolved_map[node["key"]])

        op = node.get("op")
        if op == "lookback":
            if node.get("agg", "sum") != "sum":
                raise ValueError("Only sum lookbacks are supported in publish-time Z3 checks")
            # The source array is reduced to a symbolic total. Worked-example checks validate
            # the window length and calculation against concrete monthly values.
            return self._fact(node["fact"], expected)
        if op in {"and", "or"}:
            args = [self.expr(a, "bool") for a in node["args"]]
            return z3.And(*args) if op == "and" else z3.Or(*args)
        if op == "not":
            return z3.Not(self.expr(node["args"][0], "bool"))
        if op in {"lt", "le", "gt", "ge"}:
            a, b = self._to_numeric_pair(self.expr(node["args"][0], "int"), self.expr(node["args"][1], "int"))
            return {"lt": a < b, "le": a <= b, "gt": a > b, "ge": a >= b}[op]
        if op in {"eq", "ne"}:
            a, b = self._to_numeric_pair(self.expr(node["args"][0]), self.expr(node["args"][1]))
            return a == b if op == "eq" else a != b
        if op in {"add", "sub", "mul"}:
            args = [self.expr(a, "int") for a in node["args"]]
            acc = args[0]
            for nxt in args[1:]:
                acc, nxt = self._to_numeric_pair(acc, nxt)
                acc = acc + nxt if op == "add" else acc - nxt if op == "sub" else acc * nxt
            return acc
        if op == "div":
            a, b = self._to_numeric_pair(self.expr(node["args"][0], "int"), self.expr(node["args"][1], "int"))
            return a / b
        if op == "pct":
            amount = self.expr(node["of"], "int")
            rate = self.expr(node["rate"], "real")
            return self._pct(amount, rate, node.get("mode", "half-up"), int(node.get("step", 1)))
        if op == "brackets":
            return self._brackets(node)
        if op in {"min", "max"}:
            args = [self.expr(a, "int") for a in node["args"]]
            acc = args[0]
            for nxt in args[1:]:
                acc, nxt = self._to_numeric_pair(acc, nxt)
                acc = z3.If(acc <= nxt, acc, nxt) if op == "min" else z3.If(acc >= nxt, acc, nxt)
            return acc
        if op == "if":
            cond = self.expr(node["args"][0], "bool")
            t_val, f_val = self._to_numeric_pair(self.expr(node["args"][1]), self.expr(node["args"][2]))
            return z3.If(cond, t_val, f_val)
        if op == "lookup":
            table_map = self._table(node["table"], "table")
            key = self.expr(node["key"], "int")
            if "clamp" in node:
                clamp = int(node["clamp"])
                key = z3.If(key <= clamp, key, clamp)
            return self._table_chain(table_map, key)
        if op == "lookupAddl":
            table_map = self._table(node["table"], "table")
            key = self.expr(node["key"], "int")
            base_from = int(node["from"])
            base_val = int(table_map[str(base_from)])
            addl = self.expr({"ref": node["addl"]}, "int")
            return z3.If(key <= base_from, self._table_chain(table_map, key), base_val + (key - base_from) * addl)
        if op == "geoLookup":
            table_map = self._table(node["table"], "geo table")
            geo_ns = {"zip", "municipality", "county_fips", "metro_area", "rating_area", "state"}
            is_ns = any(k in geo_ns and isinstance(v, dict) for k, v in table_map.items())
            leaves: list[Any] = []
            if is_ns:
                for k, v in table_map.items():
                    if k == "US":
                        leaves.append(v)
                    elif isinstance(v, dict):
                        leaves.extend(v.values())
            else:
                leaves.extend(table_map.values())
            if not leaves:
                raise ValueError(f"Geo table {node['table']} has no entries")
            if "subKey" in node:
                sub_key = self.expr(node["subKey"], "int")
                if "clamp" in node:
                    clamp = int(node["clamp"])
                    sub_key = z3.If(sub_key <= clamp, sub_key, clamp)
                branches = [self._table_chain(entry, sub_key) for entry in leaves if isinstance(entry, dict)]
            else:
                branches = [self.expr(entry) for entry in leaves]
            if not branches:
                raise ValueError(f"Geo table {node['table']} has no compatible entries")
            if len(branches) == 1:
                return branches[0]
            selector = self._fact(f"__geo_choice_{node['table']}", "int")
            acc = branches[-1]
            for idx in range(len(branches) - 2, -1, -1):
                b, acc = self._to_numeric_pair(branches[idx], acc)
                acc = z3.If(selector == idx, b, acc)
            return acc
        raise ValueError(f"Unsupported op {op!r} in publish checker")


def read_jurisdiction_ancestors(path: Path) -> dict[str, set[str]]:
    data = json.loads(path.read_text(encoding="utf-8"))
    entries = data.get("jurisdictions") if isinstance(data, dict) else data
    if not isinstance(entries, list):
        raise ValueError("jurisdiction hierarchy must be an array or an object containing jurisdictions")
    parents: dict[str, list[str]] = {}
    for entry in entries:
        if not isinstance(entry, dict) or not isinstance(entry.get("id"), str) or not isinstance(entry.get("parents"), list):
            raise ValueError("each jurisdiction needs a string id and a parents array")
        if entry["id"] in parents:
            raise ValueError(f"duplicate jurisdiction {entry['id']!r}")
        parents[entry["id"]] = entry["parents"]
    for jurisdiction, parent_ids in parents.items():
        if any(not isinstance(parent, str) or parent not in parents for parent in parent_ids):
            raise ValueError(f"{jurisdiction!r} has an unknown parent jurisdiction")
    state: dict[str, int] = {}
    ancestors: dict[str, set[str]] = {}

    def visit(jurisdiction: str) -> set[str]:
        status = state.get(jurisdiction, 0)
        if status == 1:
            raise ValueError(f"jurisdiction hierarchy contains a cycle at {jurisdiction!r}")
        if status == 2:
            return ancestors[jurisdiction]
        state[jurisdiction] = 1
        result: set[str] = set()
        for parent in parents[jurisdiction]:
            result.add(parent)
            result.update(visit(parent))
        state[jurisdiction] = 2
        ancestors[jurisdiction] = result
        return result

    for jurisdiction in parents:
        visit(jurisdiction)
    return ancestors


def _check_with_retries(claim: Any, seeds: tuple[int, ...] = (0, 1, 2, 3, 4)) -> tuple[Any, Any]:
    """Solve a claim, trying again when Z3 gives up: its search can time out on one run and finish on another.

    Each try has its own context and seed, so nothing learned from earlier rules steers it. If every try returns
    unknown, the caller still reports the formula as unproven.
    """
    for seed in seeds:
        context = z3.Context()
        solver = z3.Solver(ctx=context)
        solver.set("timeout", 2000)
        solver.set("random_seed", seed)
        solver.add(claim.translate(context))
        outcome = solver.check()
        if outcome != z3.unknown:
            break
    return solver, outcome


def prove_logic(record: dict[str, Any], logic: dict[str, Any], builder: Z3RuleBuilder) -> tuple[list[str], bool]:
    """The problems Z3 finds in one version's logic on the builder's day, and whether Z3 could translate it."""
    problems: list[str] = []
    builder.register_inputs(record)
    if "cases" in logic and isinstance(logic["cases"], list):
        hit_policy = logic.get("hitPolicy")
        if hit_policy not in {"FIRST", "UNIQUE", "COLLECT"}:
            return ["decision table missing valid hitPolicy (expected FIRST, UNIQUE, or COLLECT)"], False
        try:
            compiled_cases = [
                (int(c["priority"]), builder.expr(c["when"], "bool"), builder.expr(c["then"]))
                for c in logic["cases"]
            ]
            if hit_policy == "UNIQUE" and len(compiled_cases) >= 2:
                s = z3.Solver()
                s.set("timeout", 5000)
                s.add(z3.Sum([z3.If(w, 1, 0) for _, w, _ in compiled_cases]) >= 2)
                outcome = s.check()
                if outcome == z3.unknown:
                    problems.append(f"Z3 returned unknown ({s.reason_unknown()}) on the UNIQUE overlap check, so the table is unproven")
                if outcome == z3.sat:
                    model = s.model()
                    matched_rows = [
                        i for i, (_, w, _) in enumerate(compiled_cases)
                        if z3.is_true(model.evaluate(w, model_completion=True))
                    ]
                    problems.append(f"Z3 detected UNIQUE decision-table overlap across cases {matched_rows} (counterexample: {model})")
            elif hit_policy == "FIRST":
                for i, (p1, w1, t1) in enumerate(compiled_cases):
                    for j in range(i + 1, len(compiled_cases)):
                        p2, w2, t2 = compiled_cases[j]
                        if p1 != p2:
                            continue
                        s = z3.Solver()
                        s.set("timeout", 2000)
                        t1_n, t2_n = builder._to_numeric_pair(t1, t2)
                        s.add(w1, w2, t1_n != t2_n)
                        outcome = s.check()
                        if outcome == z3.unknown:
                            problems.append(f"Z3 returned unknown ({s.reason_unknown()}) on the same-priority check of cases[{i}] and cases[{j}], so the pair is unproven")
                        if outcome == z3.sat:
                            problems.append(f"Z3 detected same-priority ({p1}) contradiction between cases[{i}] and cases[{j}] (counterexample: {s.model()})")
        except NotInForce:
            raise
        except Exception as exc:
            # Fail closed: a table Z3 cannot translate or solve is unproven, so the release stops.
            return [*problems, f"Z3 cases check could not run, so the table is unproven ({exc})"], False
        return problems, True
    if "expr" not in logic:
        return problems, False
    yes_or_no = record.get("unit") == "bool"
    try:
        expr_z3 = builder.expr(logic["expr"], "bool" if yes_or_no else None)
        # A formula that gives a figure has no true or false to prove. Translating it shows that every part can be solved.
        if yes_or_no and builder.facts:
            for name, wanted, verdict in (("true", True, "true (contradictory)"), ("false", False, "false (tautology)")):
                solver, outcome = _check_with_retries(expr_z3 == wanted)
                if outcome == z3.unknown:
                    problems.append(f"Z3 returned unknown ({solver.reason_unknown()}) on the can-be-{name} check, so the formula is unproven")
                if outcome == z3.unsat:
                    problems.append(f"Z3 proved boolean rule can never be {verdict}")
    except NotInForce:
        raise
    except Exception as exc:
        # Fail closed: a formula Z3 cannot translate or solve is unproven, so the release stops.
        return [*problems, f"Z3 expr check could not run, so the formula is unproven ({exc})"], False
    return problems, True


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def compare_with_limit(record: dict[str, Any], bound: dict[str, Any]) -> tuple[int, list[str]]:
    """Compares each active figure with every version of its limit that is in force on some day of the figure's period."""
    compared = 0
    violations: list[str] = []
    kind = bound["limit"]

    def breaks(value: Any, limit: Any) -> bool:
        return value > limit if kind == "max" else value < limit

    def period(version: dict[str, Any]) -> tuple[str, str] | None:
        effective = version.get("effective") or {}
        if version.get("status") != "active" or "value" not in version or not is_valid_date(effective.get("from")):
            return None
        return effective["from"], effective.get("to") or "9999-12-31"

    for version in record.get("versions") or []:
        own = period(version)
        for limit_version in bound.get("versions") or []:
            other = period(limit_version)
            if own is None or other is None or own[0] > other[1] or other[0] > own[1]:
                continue
            day = max(own[0], other[0])
            value, limit = version["value"], limit_version["value"]
            pairs = [("", value, limit)]
            if isinstance(value, dict) and isinstance(limit, dict):
                pairs = [(f"[{key}]", value[key], limit[key]) for key in value if key in limit]
            for key, a, b in pairs:
                if _is_number(a) and _is_number(b):
                    compared += 1
                    if breaks(a, b):
                        violations.append(f"{key}: value {a} violates {kind} bound {b} of '{bound['id']}' on {day}")
    return compared, violations


def check_directory(
    rules_dir: Path,
    schema_path: Path | None = None,
    jurisdiction_hierarchy_path: Path | None = None,
) -> dict[str, Any]:
    problems: list[str] = []
    warnings: list[str] = []
    gaps: list[str] = []
    jurisdiction_ancestors: dict[str, set[str]] | None = None
    if jurisdiction_hierarchy_path:
        try:
            jurisdiction_ancestors = read_jurisdiction_ancestors(jurisdiction_hierarchy_path)
        except (OSError, json.JSONDecodeError, ValueError) as err:
            problems.append(f"jurisdiction hierarchy could not be loaded: {err}")
    validator = None
    if schema_path:
        resolved_schema = schema_path.resolve()
        if resolved_schema.suffix == ".json" and resolved_schema.is_file():
            validator = Draft202012Validator(json.loads(resolved_schema.read_text(encoding="utf-8")))

    files = sorted(rules_dir.rglob("*.json"))
    records: list[tuple[str, dict[str, Any]]] = []
    rules_by_id: dict[str, dict[str, Any]] = {}
    normalized_map: dict[str, dict[str, Any]] = {}
    seen_keys: dict[str, str] = {}

    for path in files:
        rel = path.relative_to(rules_dir).as_posix()
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as err:
            problems.append(f"{rel}: invalid JSON ({err})")
            continue
        if data.get("format") != "rule-record/1":
            continue
        if validator:
            for err in validator.iter_errors(data):
                problems.append(f"{rel}: schema error at {'/'.join(map(str, err.path)) or '(top)'}: {err.message}")

        rid = data.get("id")
        juris = data.get("jurisdiction", "UNKNOWN")
        if not isinstance(rid, str) or not rid:
            problems.append(f"{rel}: missing rule id")
            continue
        if rid in seen_keys:
            problems.append(f"{rel}: duplicate id {rid} (already in {seen_keys[rid]}); a jurisdiction's copy ends in its own code, such as .{str(juris).lower()}")
        seen_keys[rid] = rel
        rules_by_id[rid] = data
        normalized_map[normalize_id(rid)] = data
        records.append((rel, data))

    z3_checked = 0
    z3_later_days = 0
    quotes_verified = 0
    quotes_without_hash = 0
    bounds_checked = 0

    for rel, record in records:
        if jurisdiction_ancestors is not None and record.get("jurisdiction") not in jurisdiction_ancestors:
            problems.append(f"{rel}: jurisdiction {record.get('jurisdiction')!r} is missing from the supplied hierarchy")
        active_windows: list[tuple[str, str | None]] = []
        for idx, version in enumerate(record.get("versions") or []):
            # Quote SHA-256 verification
            basis = version.get("legal_basis") or []
            for item in basis:
                quote = item.get("quote")
                if quote is not None:
                    expected = item.get("quote_sha256")
                    actual = hashlib.sha256(quote.encode("utf-8")).hexdigest()
                    if expected is None:
                        quotes_without_hash += 1
                    elif actual != expected:
                        problems.append(f"{rel} version[{idx}]: quote_sha256 mismatch")
                    else:
                        quotes_verified += 1
            version_citations = sum(1 for item in basis if isinstance(item.get("citation"), str) and item.get("citation").strip())
            if version.get("status") == "active" and version_citations == 0:
                problems.append(f"{rel} version[{idx}]: active version requires at least one valid citation in legal_basis")

            if version.get("status") == "active":
                eff = version.get("effective") or {}
                start, end = eff.get("from"), eff.get("to")
                if not is_valid_date(start) or (end is not None and not is_valid_date(end)):
                    problems.append(f"{rel} version[{idx}]: invalid effective dates")
                else:
                    active_windows.append((start, end))

            # Reference integrity
            logic = version.get("logic") or {}
            refs: set[str] = set()
            collect_refs(logic, refs)
            if isinstance((version.get("uprating") or {}).get("index"), str):
                refs.add(version["uprating"]["index"])
            for ref_id in sorted(refs):
                if ref_id not in rules_by_id:
                    if normalize_id(ref_id) in normalized_map:
                        warnings.append(
                            f"{rel} version[{idx}]: reference '{ref_id}' matches '{normalized_map[normalize_id(ref_id)]['id']}' only after underscore/hyphen normalization"
                        )
                    else:
                        problems.append(f"{rel} version[{idx}]: unresolved reference '{ref_id}'")

            # Native Python Z3 publish-time checks
            if version.get("status") == "active" and is_valid_date((version.get("effective") or {}).get("from")):
                read = rules_read({"versions": [version]}, rules_by_id)
                for day_number, day in enumerate(days_to_prove(version, read)):
                    where = f"{rel} version[{idx}]" if day_number == 0 else f"{rel} version[{idx}] on {day}"
                    try:
                        found, proved = prove_logic(record, logic, Z3RuleBuilder(rules_by_id, normalized_map, day))
                    except NotInForce as exc:
                        if day_number > 0:
                            continue
                        found, proved = [f"Z3 check could not run, so the logic is unproven ({exc})"], False
                    problems.extend(f"{where}: {text}" for text in found)
                    if day_number == 0:
                        z3_checked += int(proved)
                    else:
                        z3_later_days += int(proved)

        active_windows.sort()
        found_gaps: list[tuple[str, str]] = []
        for (a_from, a_to), (b_from, _) in zip(active_windows, active_windows[1:]):
            if a_to is None or a_to >= b_from:
                problems.append(f"{rel}: overlapping active versions ({a_from}..{a_to or 'open'} and {b_from})")
                continue
            first_missing = (dt.date.fromisoformat(a_to) + dt.timedelta(days=1)).isoformat()
            last_missing = (dt.date.fromisoformat(b_from) - dt.timedelta(days=1)).isoformat()
            if first_missing <= last_missing:
                found_gaps.append((first_missing, last_missing))
        # A gap is allowed only when the record declares it with a reason. The engine refuses to answer on those days.
        declared = [
            (g.get("from"), g.get("to"), g.get("reason"))
            for g in record.get("declared_gaps") or []
            if isinstance(g, dict)
        ]
        declared_ranges = {(f, t) for f, t, _ in declared}
        for first, last in found_gaps:
            if (first, last) in declared_ranges:
                reason = next(r for f, t, r in declared if (f, t) == (first, last))
                gaps.append(f"{rel}: no active version from {first} to {last} (declared: {reason})")
            else:
                problems.append(f"{rel}: no active version from {first} to {last}; add a version or declare the gap in declared_gaps with a reason")
        for f, t, _ in declared:
            if (f, t) not in set(found_gaps):
                problems.append(f"{rel}: declared_gaps entry {f}..{t} matches no gap between active versions")

        # Governance checks: authority.replaces and bounded_by / limit
        authority = record.get("authority") or {}
        if isinstance(authority.get("replaces"), str):
            replaced = rules_by_id.get(authority["replaces"])
            if replaced is None:
                problems.append(f"{rel}: authority.replaces targets missing rule '{authority['replaces']}'")
            elif jurisdiction_ancestors is None:
                problems.append(f"{rel}: jurisdiction hierarchy is required to validate authority.replaces")
            elif record.get("jurisdiction") not in jurisdiction_ancestors or replaced.get("jurisdiction") not in jurisdiction_ancestors:
                problems.append(f"{rel}: authority.replaces uses a jurisdiction missing from the supplied hierarchy")
            elif replaced.get("jurisdiction") not in jurisdiction_ancestors[record.get("jurisdiction")]:
                problems.append(
                    f"{rel}: authority.replaces targets '{authority['replaces']}' of jurisdiction {replaced.get('jurisdiction')!r}, "
                    f"which is not an ancestor of {record.get('jurisdiction')!r}"
                )
            if not (isinstance(authority.get("type"), str) and authority["type"].strip()):
                problems.append(f"{rel}: a rule that replaces '{authority['replaces']}' must name its authority type")
        bounded_by = record.get("bounded_by")
        if isinstance(bounded_by, str):
            bound_rec = rules_by_id.get(bounded_by)
            if not bound_rec:
                problems.append(f"{rel}: bounded_by targets missing rule '{bounded_by}'")
            elif bound_rec.get("limit") not in ("min", "max"):
                if bound_rec.get("unit") != "bool":
                    warnings.append(f"{rel}: bounded_by target '{bounded_by}' has no limit ('min' or 'max')")
            else:
                compared, violations = compare_with_limit(record, bound_rec)
                bounds_checked += compared
                problems.extend(f"{rel}{text}" for text in violations)

    return {
        "ok": len(problems) == 0,
        "rulesChecked": len(records),
        "quotesVerified": quotes_verified,
        "quotesWithoutHash": quotes_without_hash,
        "z3RulesChecked": z3_checked,
        "z3LaterDaysChecked": z3_later_days,
        "boundsChecked": bounds_checked,
        "problems": problems,
        "warnings": warnings,
        "gaps": gaps,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Publish-time checker for rule-record/1 rules using Python Z3.")
    parser.add_argument("rules_dir", type=Path)
    parser.add_argument("--schema", type=Path, default=None)
    parser.add_argument("--jurisdiction-hierarchy", type=Path, default=None)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    report = check_directory(args.rules_dir, args.schema, args.jurisdiction_hierarchy)
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print(f"Rules checked: {report['rulesChecked']}")
        print(f"Quotes verified: {report['quotesVerified']}")
        print(f"Quotes without a hash, so not verified: {report['quotesWithoutHash']}")
        print(f"Z3 rules checked: {report['z3RulesChecked']}, and again on {report['z3LaterDaysChecked']} later days when a rule they read changed")
        print(f"Figures compared with the limit they are bound by: {report['boundsChecked']}")
        for w in report["warnings"]:
            print(f"WARNING: {w}")
        for g in report["gaps"]:
            print(f"NOTE: {g}")
        for p in report["problems"]:
            print(f"ERROR: {p}", file=sys.stderr)
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
