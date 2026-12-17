#!/usr/bin/env python3
"""Generate programs.json, jurisdictions.json, and facts.json from rules/."""
from __future__ import annotations

import json
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

VALID_UNITS = frozenset({
    "cents", "percent", "count", "days", "months",
    "bool", "code", "text", "date", "json",
})

# Reconciled camelCase -> snake_case aliases retained for backwards-compatible consumers.
FACT_ALIASES: dict[str, list[str]] = {
    "adjusted_gross_income": ["adjustedGrossIncome"],
    "assessed_value_cents": ["assessedValueCents"],
    "assessed_value_increase_pct": ["assessedValueIncreasePct"],
    "caretaker_child_under_6": ["caretakerChildUnder6"],
    "child_age": ["childAge"],
    "chip_eligible": ["chipEligible"],
    "countable_assets": ["countableAssets"],
    "countable_earned_income": ["countableEarnedIncome"],
    "countable_income": ["countableIncome"],
    "countable_resources": ["countableResources"],
    "disability_verified": ["disabilityVerified"],
    "earned_income": ["earnedIncome"],
    "federal_benefit_rate": ["federalBenefitRate"],
    "filer_age": ["filerAge"],
    "filing_status": ["filingStatus"],
    "fpl_150_pct_cents": ["fpl150PctCents"],
    "full_time_student": ["fullTimeStudent"],
    "gross_annual_income_cents": ["grossAnnualIncomeCents"],
    "gross_income_cents": ["grossIncomeCents"],
    "guardian_consent_present": ["guardianConsentPresent"],
    "has_shutoff_notice": ["hasShutoffNotice"],
    "household_size": ["householdSize"],
    "investment_income": ["investmentIncome"],
    "investment_income_cents": ["investmentIncomeCents"],
    "is_pregnant": ["isPregnant"],
    "is_primary_residence": ["isPrimaryResidence"],
    "is_pwd_account_holder": ["isPwdAccountHolder"],
    "magi_income": ["magiIncome"],
    "medically_frail": ["medicallyFrail"],
    "receives_snap_tanf_ssi": ["receivesSnapTanfSsi"],
    "tanf_countable_months": ["tanfCountableMonths"],
    "utility_service_terminated": ["utilityServiceTerminated"],
    "wage_tax_paid_cents": ["wageTaxPaidCents"],
    "years_owned": ["yearsOwned"],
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


def main() -> None:
    programs: dict[str, dict] = {}
    jurisdictions: dict[str, dict] = {}
    facts: dict[str, dict] = {}

    for path in sorted(ROOT.glob("rules/*/*/*.json")):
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
    juris_list = [
        {"id": v["id"], "ruleCount": v["ruleCount"], "programs": sorted(v["programs"])}
        for _, v in sorted(jurisdictions.items())
    ]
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
        if v["id"] in FACT_ALIASES:
            item["aliases"] = FACT_ALIASES[v["id"]]
        fact_list.append(item)

    (ROOT / "catalogs" / "programs.json").write_text(json.dumps({"format": "catalog/1", "count": len(prog_list), "programs": prog_list}, indent=2) + "\n", encoding="utf-8")
    (ROOT / "catalogs" / "jurisdictions.json").write_text(json.dumps({"format": "catalog/1", "count": len(juris_list), "jurisdictions": juris_list}, indent=2) + "\n", encoding="utf-8")
    (ROOT / "catalogs" / "facts.json").write_text(json.dumps({"format": "catalog/1", "count": len(fact_list), "facts": fact_list}, indent=2) + "\n", encoding="utf-8")
    print(f"Generated catalogs: {len(prog_list)} programs, {len(juris_list)} jurisdictions, {len(fact_list)} facts.")


if __name__ == "__main__":
    main()
