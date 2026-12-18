#!/usr/bin/env python3
"""Native Z3 runtime worker for neurosymbolic rule verification.

Reads a JSON payload from stdin:
  {
    "declarations": ["(declare-const ...)", ...],
    "ruleAssertions": [{"label": "rule:...", "expr": "(= ...)"}],
    "factAssertions": [{"label": "fact:...", "name": "...", "symbol": "...", "sort": "Int"|"Real"|"Bool", "value": ...}],
    "resultSymbol": "rule_result",
    "resultSort": "Int"|"Real"|"Bool",
    "explainDenial": true,
    "findCounterfactuals": true,
    "timeoutMs": 5000
  }

Writes a JSON result to stdout with:
  status, value, uniqueness, because (unsat core), counterfactuals, solverVersion.
"""
from __future__ import annotations

import json
import sys
from typing import Any

import z3


def smt_literal(value: Any, sort: str) -> str:
    if sort == "Bool":
        return "true" if bool(value) else "false"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return f"(- {abs(value)})" if value < 0 else str(value)
    text = str(abs(float(value)))
    return f"(- {text})" if float(value) < 0 else text


def extract_model_value(model: z3.ModelRef, symbol: str, sort: str) -> Any:
    for decl in model.decls():
        if decl.name() == symbol:
            val = model[decl]
            if sort == "Bool":
                return z3.is_true(val)
            if z3.is_int_value(val):
                return val.as_long()
            if z3.is_rational_value(val):
                num = val.numerator_as_long()
                den = val.denominator_as_long()
                return num // den if den == 1 else num / den
            return str(val)
    return None


def build_base_smt(declarations: list[str], rule_assertions: list[dict], fact_assertions: list[dict], skip_fact: str | None = None) -> str:
    lines = list(declarations)
    for fa in fact_assertions:
        if skip_fact is not None and fa["name"] == skip_fact:
            continue
        lines.append(f"(assert {fa['expr']})")
    for ra in rule_assertions:
        lines.append(f"(assert {ra['expr']})")
    return "\n".join(lines)


def run_request(req: dict[str, Any]) -> dict[str, Any]:
    declarations = req["declarations"]
    rule_assertions = req["ruleAssertions"]
    fact_assertions = req["factAssertions"]
    result_symbol = req["resultSymbol"]
    result_sort = req["resultSort"]
    timeout_ms = int(req.get("timeoutMs", 5000))
    explain_denial = bool(req.get("explainDenial", True))
    find_counterfactuals = bool(req.get("findCounterfactuals", True))
    version = z3.get_version_string()

    # 1. Solve for the result
    base_smt = build_base_smt(declarations, rule_assertions, fact_assertions)
    solver = z3.Solver()
    solver.set("timeout", timeout_ms)
    solver.from_string(base_smt)
    status = str(solver.check())
    if status != "sat":
        return {
            "status": status,
            "reason": solver.reason_unknown() if status == "unknown" else None,
            "uniqueness": None,
            "value": None,
            "solverVersion": version,
        }

    value = extract_model_value(solver.model(), result_symbol, result_sort)
    if value is None:
        return {"status": "unknown", "uniqueness": None, "value": None, "solverVersion": version, "error": "result symbol missing from model"}

    # 2. Prove uniqueness: assert (not (= rule_result value)) must be unsat
    uniq_solver = z3.Solver()
    uniq_solver.set("timeout", timeout_ms)
    lit = smt_literal(value, result_sort)
    uniq_solver.from_string(f"{base_smt}\n(assert (not (= {result_symbol} {lit})))")
    uniqueness = str(uniq_solver.check())
    uniqueness_reason = uniq_solver.reason_unknown() if uniqueness == "unknown" else None

    because = None
    counterfactuals: list[dict[str, Any]] = []

    # 3. Unsat-core denial explanation for false boolean rules
    if result_sort == "Bool" and value is False and explain_denial:
        core_solver = z3.Solver()
        core_solver.set("timeout", timeout_ms)
        core_solver.set("unsat_core", True)
        decl_text = "\n".join(declarations)
        label_map: dict[str, str] = {}
        idx = 0
        for fa in fact_assertions:
            tag = f"track_{idx}"
            idx += 1
            label_map[tag] = fa["label"]
            asts = z3.parse_smt2_string(f"{decl_text}\n(assert {fa['expr']})")
            for a in asts:
                core_solver.assert_and_track(a, tag)
        for ra in rule_assertions:
            tag = f"track_{idx}"
            idx += 1
            label_map[tag] = ra["label"]
            asts = z3.parse_smt2_string(f"{decl_text}\n(assert {ra['expr']})")
            for a in asts:
                core_solver.assert_and_track(a, tag)
        for a in z3.parse_smt2_string(f"{decl_text}\n(assert (= {result_symbol} true))"):
            core_solver.add(a)
        if core_solver.check() == z3.unsat:
            core_tags = [str(c) for c in core_solver.unsat_core()]
            labels = [label_map[t] for t in core_tags if t in label_map]
            because = {
                "rules": sorted({lb[5:] for lb in labels if lb.startswith("rule:")}),
                "facts": sorted({lb[5:] for lb in labels if lb.startswith("fact:")}),
            }

    # 4. Symbolic counterfactuals: relax one fact at a time and find minimal change flipping result to true
    if result_sort == "Bool" and value is False and find_counterfactuals:
        per_fact_timeout = max(250, min(1500, timeout_ms // max(1, len(fact_assertions))))
        for fa in fact_assertions[:12]:
            fname = fa["name"]
            fsym = fa["symbol"]
            fsort = fa["sort"]
            fkind = fa.get("kind", fsort)
            orig = fa["value"]
            if fkind not in ("Int", "Bool"):
                continue
            relaxed_smt = build_base_smt(declarations, rule_assertions, fact_assertions, skip_fact=fname)
            if fsort == "Bool":
                cf_solver = z3.Solver()
                cf_solver.set("timeout", per_fact_timeout)
                flipped = "false" if orig else "true"
                cf_solver.from_string(f"{relaxed_smt}\n(assert (= {fsym} {flipped}))\n(assert (= {result_symbol} true))")
                if cf_solver.check() == z3.sat:
                    counterfactuals.append({"fact": fname, "from": bool(orig), "to": not bool(orig), "delta": None})
            elif fsort == "Int" and isinstance(orig, int):
                opt = z3.Optimize()
                opt.set("timeout", per_fact_timeout)
                orig_lit = smt_literal(orig, "Int")
                opt.from_string(
                    f"{relaxed_smt}\n"
                    f"(assert (= {result_symbol} true))\n"
                    f"(assert (>= {fsym} 0))\n"
                    f"(declare-const __cf_dist Int)\n"
                    f"(assert (= __cf_dist (ite (>= {fsym} {orig_lit}) (- {fsym} {orig_lit}) (- {orig_lit} {fsym}))))\n"
                    f"(minimize __cf_dist)\n"
                )
                if opt.check() == z3.sat:
                    new_val = extract_model_value(opt.model(), fsym, "Int")
                    if isinstance(new_val, int) and new_val != orig:
                        counterfactuals.append({"fact": fname, "from": orig, "to": new_val, "delta": new_val - orig})

    return {
        "status": status,
        "value": value,
        "uniqueness": uniqueness,
        "uniquenessReason": uniqueness_reason,
        "because": because,
        "counterfactuals": counterfactuals,
        "solverVersion": version,
    }


def run_program_request(req: dict) -> dict:
    declarations = req.get("declarations") or []
    rule_assertions = req.get("ruleAssertions") or []
    fact_assertions = req.get("factAssertions") or []
    axiom_symbols = req.get("axiomSymbols") or []
    timeout_ms = int(req.get("timeoutMs") or 5000)
    explain_denial = bool(req.get("explainDenial", True))
    find_counterfactuals = bool(req.get("findCounterfactuals", True))

    version = z3.get_version_string()
    base_smt = build_base_smt(declarations, rule_assertions, fact_assertions)

    # 1. Evaluate each individual axiom under the supplied ABox facts (without forcing axioms true)
    eval_solver = z3.Solver()
    eval_solver.set("timeout", timeout_ms)
    eval_solver.from_string(base_smt)
    eval_check = eval_solver.check()
    if eval_check != z3.sat:
        return {
            "status": str(eval_check),
            "decision": "unknown",
            "reason": eval_solver.reason_unknown() if eval_check == z3.unknown else "fact_assertions_unsat",
            "satisfiedAxioms": [],
            "violatedAxioms": [],
            "unsatCore": None,
            "counterfactuals": [],
            "solverVersion": version,
        }

    eval_model = eval_solver.model()
    satisfied_axioms = []
    violated_axioms = []
    for ax in axiom_symbols:
        val = extract_model_value(eval_model, ax["symbol"], "Bool")
        if val is True:
            satisfied_axioms.append(ax["ruleId"])
        else:
            violated_axioms.append(ax["ruleId"])

    # 2. Joint TBox + ABox satisfiability check with tracked assertions for minimal unsat core
    decl_text = "\n".join(declarations)
    joint_solver = z3.Solver()
    joint_solver.set("timeout", timeout_ms)
    if explain_denial:
        joint_solver.set("unsat_core", True)

    label_map: dict[str, str] = {}
    idx = 0
    for ra in rule_assertions:
        for a in z3.parse_smt2_string(f"{decl_text}\n(assert {ra['expr']})"):
            joint_solver.add(a)
    for fa in fact_assertions:
        tag = f"track_{idx}"
        idx += 1
        label_map[tag] = f"fact:{fa['name']}"
        for a in z3.parse_smt2_string(f"{decl_text}\n(assert {fa['expr']})"):
            joint_solver.assert_and_track(a, tag)
    for ax in axiom_symbols:
        tag = f"track_{idx}"
        idx += 1
        label_map[tag] = f"rule:{ax['ruleId']}"
        for a in z3.parse_smt2_string(f"{decl_text}\n(assert (= {ax['symbol']} true))"):
            joint_solver.assert_and_track(a, tag)

    joint_check = joint_solver.check()
    if joint_check == z3.sat:
        return {
            "status": "sat",
            "decision": "eligible",
            "satisfiedAxioms": satisfied_axioms,
            "violatedAxioms": violated_axioms,
            "unsatCore": None,
            "counterfactuals": [],
            "solverVersion": version,
        }
    if joint_check == z3.unknown:
        return {
            "status": "unknown",
            "decision": "unknown",
            "reason": joint_solver.reason_unknown(),
            "satisfiedAxioms": satisfied_axioms,
            "violatedAxioms": violated_axioms,
            "unsatCore": None,
            "counterfactuals": [],
            "solverVersion": version,
        }

    # 3. UNSAT -> extract minimal unsat core across all axioms and facts
    unsat_core = None
    core_facts: set[str] = set()
    if explain_denial:
        core_tags = [str(c) for c in joint_solver.unsat_core()]
        labels = [label_map[t] for t in core_tags if t in label_map]
        core_rules = sorted({lb[5:] for lb in labels if lb.startswith("rule:")})
        core_facts = {lb[5:] for lb in labels if lb.startswith("fact:")}
        unsat_core = {"rules": core_rules, "facts": sorted(core_facts)}

    # 4. Joint counterfactuals: relax one fact at a time and satisfy EVERY axiom in the TBox simultaneously
    counterfactuals = []
    if find_counterfactuals and axiom_symbols:
        all_axioms_true = "\n".join(f"(assert (= {ax['symbol']} true))" for ax in axiom_symbols)
        ordered_facts = sorted(fact_assertions, key=lambda fa: (0 if fa["name"] in core_facts else 1, fa["name"]))
        per_fact_timeout = max(250, min(1500, timeout_ms // max(1, min(12, len(ordered_facts)))))
        for fa in ordered_facts[:12]:
            fname = fa["name"]
            fsym = fa["symbol"]
            fsort = fa["sort"]
            fkind = fa.get("kind", fsort)
            orig = fa["value"]
            if fkind not in ("Int", "Bool"):
                continue
            relaxed_smt = build_base_smt(declarations, rule_assertions, fact_assertions, skip_fact=fname)
            if fsort == "Bool":
                cf_solver = z3.Solver()
                cf_solver.set("timeout", per_fact_timeout)
                flipped = "false" if orig else "true"
                cf_solver.from_string(f"{relaxed_smt}\n(assert (= {fsym} {flipped}))\n{all_axioms_true}")
                if cf_solver.check() == z3.sat:
                    counterfactuals.append({"fact": fname, "from": bool(orig), "to": not bool(orig), "delta": None})
            elif fsort == "Int" and isinstance(orig, int):
                opt = z3.Optimize()
                opt.set("timeout", per_fact_timeout)
                orig_lit = smt_literal(orig, "Int")
                opt.from_string(
                    f"{relaxed_smt}\n"
                    f"{all_axioms_true}\n"
                    f"(assert (>= {fsym} 0))\n"
                    f"(declare-const __cf_dist Int)\n"
                    f"(assert (= __cf_dist (ite (>= {fsym} {orig_lit}) (- {fsym} {orig_lit}) (- {orig_lit} {fsym}))))\n"
                    f"(minimize __cf_dist)\n"
                )
                if opt.check() == z3.sat:
                    new_val = extract_model_value(opt.model(), fsym, "Int")
                    if isinstance(new_val, int) and new_val != orig:
                        counterfactuals.append({"fact": fname, "from": orig, "to": new_val, "delta": new_val - orig})

    return {
        "status": "unsat",
        "decision": "ineligible",
        "satisfiedAxioms": satisfied_axioms,
        "violatedAxioms": violated_axioms,
        "unsatCore": unsat_core,
        "counterfactuals": counterfactuals,
        "solverVersion": version,
    }


def main() -> int:
    if "--serve" in sys.argv[1:]:
        for line in sys.stdin:
            text = line.strip()
            if not text:
                continue
            try:
                req = json.loads(text)
                out = run_program_request(req) if req.get("mode") == "program" else run_request(req)
            except Exception as exc:
                out = {"status": "error", "error": str(exc)}
            sys.stdout.write(json.dumps(out) + "\n")
            sys.stdout.flush()
        return 0
    try:
        req = json.loads(sys.stdin.read() or "{}")
        out = run_program_request(req) if req.get("mode") == "program" else run_request(req)
        sys.stdout.write(json.dumps(out))
        return 0
    except Exception as exc:
        sys.stdout.write(json.dumps({"status": "error", "error": str(exc)}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
