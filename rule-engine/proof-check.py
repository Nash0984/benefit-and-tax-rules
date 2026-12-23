#!/usr/bin/env python3
"""Independent proof check of the uniqueness claim for one rule result.

Reads one JSON request from stdin: the same declarations and assertions the Z3 worker used, the result symbol and
sort, and the answer Z3 found. The Ethos binary and the CPC signature folder come only from the environment
(ETHOS_BIN and CPC_SIGNATURE_DIR), never from the request.

cvc5 (not Z3) is asked whether the facts and rules allow any answer other than that one. It must answer unsat and
write a refutation proof in the CPC format. Ethos, a separate small checker, then reads the proof. Only the Ethos
output `correct` counts. Ethos also checks that every assumption in the proof is an assertion of the original script
(the reference input) and that the proof ends in false. `incomplete` means the proof holds a `trust` step with no
justification, and is not a pass.

Not covered: that the SMT-LIB script says what the rule says. That stays trusted.

Writes one JSON object to stdout: status, and details when it is not `correct`.
"""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

from smt_text import build_base_smt, smt_literal

ETHOS_TIMEOUT_SECONDS = 30


def prove_unsat(script: str, timeout_ms: int) -> tuple[str, str | None, str]:
    """Runs cvc5 on the script. Returns (result, proof text or None, cvc5 version)."""
    import cvc5

    term_manager = cvc5.TermManager()
    solver = cvc5.Solver(term_manager)
    solver.setOption("produce-proofs", "true")
    solver.setOption("proof-granularity", "dsl-rewrite")
    solver.setOption("tlimit-per", str(timeout_ms))
    symbols = cvc5.SymbolManager(term_manager)
    parser = cvc5.InputParser(solver, symbols)
    parser.setStringInput(cvc5.InputLanguage.SMT_LIB_2_6, script, "proof-check")
    result = "none"
    while True:
        command = parser.nextCommand()
        if command.isNull():
            break
        output = command.invoke(solver, symbols)
        if output and output.strip() in {"sat", "unsat", "unknown"}:
            result = output.strip()
    version = solver.getVersion()
    if isinstance(version, bytes):
        version = version.decode("utf-8")
    version = f"cvc5 {version}"
    if result != "unsat":
        return result, None, version
    proof = solver.proofToString(solver.getProof()[0])
    if isinstance(proof, bytes):
        proof = proof.decode("utf-8")
    return result, proof, version


def proof_file_text(proof: str, signature_dir: str, reference_path: str) -> str:
    """The text Ethos reads: the CPC signatures, the original problem as the reference input, then the proof
    without the outer parentheses cvc5 prints. With the reference, Ethos checks that every assumption in the proof
    is an assertion of the original script, so a cvc5 that changed the input is caught."""
    lines = proof.split("\n")
    if lines and lines[0].strip() == "(":
        lines = lines[1:]
    while lines and not lines[-1].strip():
        lines.pop()
    if lines and lines[-1].strip() == ")":
        lines = lines[:-1]
    # The reference file already declares the symbols. A second declaration in the proof makes new symbols, so none of
    # the proof's assumptions would match a reference assertion.
    lines = [line for line in lines if not line.startswith("(declare-const ")]
    header = [
        f'(include "{signature_dir}/Cpc.eo")',
        f'(include "{signature_dir}/expert/CpcExpert.eo")',
        f'(reference "{reference_path}")',
    ]
    return "\n".join(header + lines) + "\n"


def checker_paths() -> tuple[str, str]:
    """The Ethos binary and the CPC signature folder from the environment. Raises OSError when either is missing."""
    binary = os.environ.get("ETHOS_BIN", "")
    signatures = os.environ.get("CPC_SIGNATURE_DIR", "")
    if not (os.path.isabs(binary) and os.access(binary, os.X_OK)):
        raise OSError("ETHOS_BIN is not an executable absolute path")
    if not (os.path.isabs(signatures) and os.path.isfile(os.path.join(signatures, "Cpc.eo"))):
        raise OSError("CPC_SIGNATURE_DIR does not hold Cpc.eo")
    return binary, signatures


def run_request(req: dict[str, Any]) -> dict[str, Any]:
    ethos_binary, signature_dir = checker_paths()
    started = time.monotonic()
    sort = req["resultSort"]
    symbol = req["resultSymbol"]
    base = build_base_smt(req["declarations"], req["ruleAssertions"], req["factAssertions"])
    script = f"(set-logic ALL)\n{base}\n(assert (not (= {symbol} {smt_literal(req['value'], sort)})))\n(check-sat)\n"
    result, proof, version = prove_unsat(script, int(req.get("timeoutMs", 5000)))
    if result != "unsat" or proof is None:
        return {"status": "solver_" + result, "solver": version}
    with tempfile.TemporaryDirectory(prefix="proof-check-") as tmp:
        path = Path(tmp) / "proof.cpc"
        problem = Path(tmp) / "problem.smt2"
        problem.write_text(script, encoding="utf-8")
        path.write_text(proof_file_text(proof, signature_dir, str(problem)), encoding="utf-8")
        try:
            run = subprocess.run(
                [ethos_binary, "--require-proof-of-false", str(path)], capture_output=True, text=True, timeout=ETHOS_TIMEOUT_SECONDS, check=False
            )
        except subprocess.TimeoutExpired:
            return {"status": "checker_timeout", "solver": version}
        verdict = run.stdout.strip().splitlines()[-1] if run.stdout.strip() else ""
        status = verdict if verdict in {"correct", "incomplete"} else "checker_rejected"
        out: dict[str, Any] = {
            "status": status,
            "solver": version,
            "proofSha256": hashlib.sha256(path.read_bytes()).hexdigest(),
            "elapsedMs": round((time.monotonic() - started) * 1000),
        }
        if status == "checker_rejected":
            out["detail"] = (run.stderr or run.stdout).strip()[:300]
        return out


def main() -> int:
    try:
        print(json.dumps(run_request(json.loads(sys.stdin.read()))))
    except ImportError:
        print(json.dumps({"status": "unavailable", "detail": "the cvc5 Python package is not installed"}))
    except Exception as error:  # fail closed: any failure means the proof was not checked
        print(json.dumps({"status": "unavailable", "detail": f"{type(error).__name__}: {error}"[:300]}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
