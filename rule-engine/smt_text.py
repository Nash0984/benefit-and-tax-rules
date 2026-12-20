"""SMT-LIB text shared by the Z3 worker and the independent proof check. Imports no solver."""
from __future__ import annotations

from typing import Any


def smt_literal(value: Any, sort: str) -> str:
    if sort == "Bool":
        return "true" if bool(value) else "false"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return f"(- {abs(value)})" if value < 0 else str(value)
    text = str(abs(float(value)))
    return f"(- {text})" if float(value) < 0 else text


def build_base_smt(declarations: list[str], rule_assertions: list[dict], fact_assertions: list[dict], skip_fact: str | None = None) -> str:
    lines = list(declarations)
    for fa in fact_assertions:
        if skip_fact is not None and fa["name"] == skip_fact:
            continue
        lines.append(f"(assert {fa['expr']})")
    for ra in rule_assertions:
        lines.append(f"(assert {ra['expr']})")
    return "\n".join(lines)
