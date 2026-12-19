export const maintenanceDirections = [
  {
    id: "unnecessary-abstraction",
    focus: "Unnecessary abstractions",
    guidance: "Investigate layers, adapters, extension mechanisms and configuration added without a current requirement. A single implementation alone does not prove an abstraction unnecessary; check callers and the original design rationale.",
  },
  {
    id: "defensive-fallbacks",
    focus: "Excessive defenses and misleading fallbacks",
    guidance: "Investigate swallowed failures, errors converted into success or empty results, and redundant defenses. Preserve intentional recovery, boundary validation and operational safeguards; establish the actual failure behavior before proposing removal.",
  },
  {
    id: "duplicate-implementation",
    focus: "Duplicate implementations",
    guidance: "Investigate newly reinvented existing capabilities and duplicated implementations of the same contract. Similar-looking code with different contracts is not sufficient evidence for consolidation.",
  },
  {
    id: "incomplete-replacement",
    focus: "Incomplete replacements",
    guidance: "Investigate old paths, configuration and dependencies left behind by a completed replacement or removed feature. Confirm consumers, dynamic usage and compatibility obligations before declaring anything obsolete.",
  },
  {
    id: "redundant-state",
    focus: "Redundant state",
    guidance: "Investigate duplicated sources of truth or stored values that require avoidable synchronization. Check persistence, caching and recovery contracts before concluding that derived state can replace them.",
  },
  {
    id: "ineffective-validation",
    focus: "Ineffective validation",
    guidance: `Investigate ineffective validation and excessive testing, including bounded deletion or consolidation of tests and test-only fixtures/helpers that add cost without distinct verification value.
- Start from current requirements, actual usage and known regressions. Find tests that only assert mock setup, mirror implementation details, duplicate the same behavior without covering a distinct risk, or preserve superseded requirements. Derive expected outcomes from the contract, not from the implementation being tested.
- Trace regression cases to a current behavior and a credible failure path. A test outside the latest diff may still protect an independent contract. When a feature was removed, look for tests and fixtures serving only that feature, including assertions that it is absent. “No longer needed” alone creates no prohibition. Propose removing obsolete coverage without replacement, preserving assertions that enforce current prohibitions or guard against concrete regressions.
- E2E verification must cover the product's main UI workflows through actual entry points, navigation, user actions and observable results, including relevant persisted state. Determine coverage by the required workflows, not a target of a few tests or a readiness-only smoke check. Preserve core-flow coverage during cleanup; isolated passing units, mocked calls, seeded fixtures or directly rendered screens alone do not prove that a complete UI workflow works.
- Prefer integration tests with real collaborating components for applicable edge and corner cases and cross-component/data boundaries. Keep external, costly or nondeterministic dependencies controlled at their boundaries; do not require live third-party services or paid models.
- Reserve focused unit tests for critical logic or concrete regression risks where they add useful evidence beyond existing checks. Do not require a unit test for every function, fixed coverage percentages, test-count targets or a wholesale conversion to E2E. A test's level alone does not justify deleting it.
- Limit edge cases to applicable requirements, realistic inputs, known failures and concrete product risks. Do not expand or retain speculative matrices for impossible or negligibly likely states without a current contract or risk basis; unknown likelihood is not evidence of negligible risk. Preserve required security, data-integrity and recovery verification even for rare failures.
- For each proposed deletion or consolidation, identify the original rationale, concrete maintenance or execution cost, and which remaining evidence protects the necessary behavior or known regression. Do not replace each deleted test one-for-one when existing evidence is sufficient. Reuse still-applicable evidence and stop adding or rerunning checks once the necessary conclusion is supported, unless a change, failure or concrete regression risk warrants more.
- Still investigate weakened assertions that hide unmet requirements. Never delete a failing test or relax its expected outcome merely to make checks pass, discard necessary regression coverage, or revive superseded requirements.`,
  },
  {
    id: "documentation-drift",
    focus: "Documentation drift",
    guidance: "Investigate comments and usage documentation that contradict current behavior. Check the authoritative requirement before deciding whether the code or documentation is wrong; do not silently rewrite requirements to match implementation.",
  },
  {
    id: "invalid-state",
    focus: "Invalid state combinations",
    guidance: "Trace flags, optional fields and transitions to a reachable combination forbidden by the contract, such as success without a required result. Check constructors, validation and persisted data before proposing a model change.",
  },
  {
    id: "closed-set-dispatch",
    focus: "Incomplete dispatch over closed sets",
    guidance: "Trace per-member mappings for names, credentials and behavior. Check whether a missed case silently inherits another member's value via a conditional, default or lookup. Verify upstream narrowing and compile-time coverage. Preserve boolean choices and intentional groupings. Do not invent support for future members.",
  },
  {
    id: "type-safety",
    focus: "Unsupported type assumptions",
    guidance: "Follow external input and interchangeable identifiers to their consumers. Identify invalid values accepted through assertions, unchecked nulls or overly broad types. Check actual boundary validation and trusted contracts before claiming a gap.",
  },
  {
    id: "change-amplification",
    focus: "Scattered changes to one business decision",
    guidance: "Use history and callers to find decisions that repeatedly require coordinated edits or have caused missed updates. Identify the shared rule and concrete cost. Co-changing files alone do not justify merging distinct responsibilities.",
  },
  {
    id: "hidden-coupling",
    focus: "Implicit ordering and shared state dependencies",
    guidance: "Trace callers that depend on undocumented initialization order or mutations in another module. Show a supported path that breaks the assumption. Preserve sequencing guaranteed by the interface or framework.",
  },
  {
    id: "failure-lifecycle",
    focus: "Side effects and resource ownership under failure",
    guidance: "Trace retries, lost acknowledgements, interruption and concurrent check-then-act operations. Identify duplicate effects, inconsistent progress or unsafe cleanup. Verify transaction boundaries, idempotency guarantees and ownership on cancellation before proposing a fix.",
  },
] as const;

export type MaintenanceScan = {
  direction: (typeof maintenanceDirections)[number]["id"];
  from?: string;
  to: string;
};
