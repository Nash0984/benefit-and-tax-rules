export const VERIFICATION_REASON_CODES_DESCRIPTION = 'Reason returned with an optional independent check. Checker availability codes explain why the checker could not run; they do not mean the rule is unsupported. Rule limitation codes describe unsupported or invalid encoded logic. Fact codes describe missing or invalid inputs. Proof outcome codes describe results the checker could not prove.';

export const VERIFICATION_REASON_CODES = Object.freeze([
  { const: 'Z3_NOT_CONFIGURED', title: 'Checker not configured', description: 'Checker availability: no independent checker is configured.' },
  { const: 'Z3_RELEASE_MISMATCH', title: 'Checker release mismatch', description: 'Checker availability: the checker uses a different rules release.' },
  { const: 'RELEASE_MISMATCH', title: 'Checker release mismatch', description: 'Checker availability: compatibility alias for a checker using a different rules release.' },
  { const: 'Z3_RUNTIME_UNAVAILABLE', title: 'Checker unavailable', description: 'Checker availability: the checker could not be reached or did not provide usable availability information.' },
  { const: 'SOLVER_UNAVAILABLE', title: 'Checker unavailable', description: 'Checker availability: the independent checker could not complete the request.' },
  { const: 'SOLVER_TIMEOUT', title: 'Checker timed out', description: 'Checker availability: the independent check exceeded its time limit.' },
  { const: 'Z3_RUNTIME_TIMEOUT', title: 'Checker timed out', description: 'Checker availability: compatibility alias for an independent check that exceeded its time limit.' },
  { const: 'VERIFICATION_DISABLED', title: 'Checker disabled', description: 'Checker availability: independent checking is disabled for this service.' },
  { const: 'SOLVER_BAD_OUTPUT', title: 'Checker returned invalid output', description: 'Checker failure: the configured checker returned a response that could not be used.' },
  { const: 'RULE_UNSUPPORTED', title: 'Rule not supported', description: 'Rule limitation: the checker does not support this rule.' },
  { const: 'RULE_LOGIC_UNSUPPORTED', title: 'Rule logic not supported', description: 'Rule limitation: the checker does not support this rule logic.' },
  { const: 'RULE_VALUE_UNSUPPORTED', title: 'Rule value not supported', description: 'Rule limitation: the rule contains a value the checker cannot represent.' },
  { const: 'RULE_PERCENT_UNSUPPORTED', title: 'Percentage operation not supported', description: 'Rule limitation: the percentage operation is outside the checker’s supported logic.' },
  { const: 'RULE_BRACKETS_UNSUPPORTED', title: 'Bracket operation not supported', description: 'Rule limitation: the bracket operation is outside the checker’s supported logic.' },
  { const: 'RULE_EXPRESSION_UNSUPPORTED', title: 'Rule expression not supported', description: 'Rule limitation: the expression uses an operation the checker does not support.' },
  { const: 'RULE_COMPILATION_FAILED', title: 'Rule could not be compiled', description: 'Rule limitation: the encoded rule could not be translated into a check.' },
  { const: 'RULE_VERSION_INVALID', title: 'Rule version invalid', description: 'Rule limitation: the rule version has no supported value or logic.' },
  { const: 'RULE_EXPRESSION_INVALID', title: 'Rule expression invalid', description: 'Rule limitation: the encoded expression is invalid.' },
  { const: 'RULE_EXPRESSION_TYPE_INVALID', title: 'Rule expression type invalid', description: 'Rule limitation: the encoded expression has an invalid type.' },
  { const: 'RULE_LOOKUP_INVALID', title: 'Rule lookup invalid', description: 'Rule limitation: the encoded rule lookup is invalid.' },
  { const: 'RULE_NUMBER_INVALID', title: 'Rule number invalid', description: 'Rule limitation: the encoded rule contains a non-finite number.' },
  { const: 'RULE_PERCENT_INVALID', title: 'Percentage operation invalid', description: 'Rule limitation: the encoded percentage operation is invalid.' },
  { const: 'RULE_BRACKETS_INVALID', title: 'Bracket schedule invalid', description: 'Rule limitation: the encoded bracket schedule is invalid.' },
  { const: 'RULE_TABLE_INVALID', title: 'Rule table invalid', description: 'Rule limitation: the encoded rule table is invalid.' },
  { const: 'RULE_REFERENCE_CYCLE', title: 'Rule reference cycle', description: 'Rule limitation: the rule references itself through a cycle.' },
  { const: 'REQUIRED_FACTS_MISSING_OR_INVALID', title: 'Required facts missing or invalid', description: 'Fact issue: one or more facts required by the checker are missing or invalid; this does not indicate checker unavailability.' },
  { const: 'RULE_FACTS_INVALID', title: 'Facts invalid', description: 'Fact issue: the supplied facts are not a valid fact object.' },
  { const: 'FACT_TYPE_CONFLICT', title: 'Fact unit conflict', description: 'Fact issue: a fact’s unit does not match the unit required by the rule.' },
  { const: 'FACT_PERIOD_CONFLICT', title: 'Fact period conflict', description: 'Fact issue: a fact’s period does not match the period required by the rule.' },
  { const: 'INVALID_EFFECTIVE_DATE', title: 'Effective date invalid', description: 'Input issue: the requested effective date is not a valid date.' },
  { const: 'RULE_RESULT_UNPROVEN', title: 'Result not proven', description: 'Proof outcome: the checker could not prove that the calculated result is unique.' },
  { const: 'RULE_SOLVER_NO_RESULT', title: 'No solver result', description: 'Proof outcome: the solver returned no usable result.' },
  { const: 'VERIFICATION_UNRESOLVED', title: 'Verification unresolved', description: 'Proof outcome: the check did not produce a conclusive result.' },
  { const: 'RULE_VERSION_UNAVAILABLE', title: 'Rule version unavailable', description: 'Rule data issue: no usable version was available for the requested date.' },
  { const: 'UNKNOWN_RULE', title: 'Unknown rule', description: 'Rule data issue: the requested rule could not be found by the checker.' },
  { const: 'RULE_QUOTE_HASH_INVALID', title: 'Legal quote hash invalid', description: 'Rule data issue: a legal quote hash is missing or malformed.' },
  { const: 'RULE_QUOTE_HASH_MISMATCH', title: 'Legal quote hash mismatch', description: 'Rule data issue: a legal quote does not match its recorded hash.' },
  { const: 'RULE_CITATION_MISSING', title: 'Rule citation missing', description: 'Rule data issue: the active rule version has no legal citation.' },
].map(Object.freeze));

export function verificationReasonCodeSchema({ nullable = false } = {}) {
  return {
    type: nullable ? ['string', 'null'] : 'string',
    description: VERIFICATION_REASON_CODES_DESCRIPTION,
    oneOf: [
      ...(nullable ? [{ const: null, title: 'No reason', description: 'The check completed with a proven result.' }] : []),
      ...VERIFICATION_REASON_CODES.map((reason) => ({ ...reason })),
    ],
  };
}
