export const maintenanceDirections = [
  {
    id: "unnecessary-abstraction",
    focus: "Unnecessary abstractions",
  },
  {
    id: "defensive-fallbacks",
    focus: "Excessive defenses and misleading fallbacks",
  },
  {
    id: "duplicate-implementation",
    focus: "Duplicate implementations",
  },
  {
    id: "incomplete-replacement",
    focus: "Incomplete replacements",
  },
  {
    id: "redundant-state",
    focus: "Redundant state",
  },
  {
    id: "ineffective-validation",
    focus: "Ineffective validation",
  },
  {
    id: "documentation-drift",
    focus: "Documentation drift",
  },
  {
    id: "invalid-state",
    focus: "Invalid state combinations",
  },
  {
    id: "closed-set-dispatch",
    focus: "Incomplete dispatch over closed sets",
  },
  {
    id: "type-safety",
    focus: "Unsupported type assumptions",
  },
  {
    id: "change-amplification",
    focus: "Scattered changes to one business decision",
  },
  {
    id: "hidden-coupling",
    focus: "Implicit ordering and shared state dependencies",
  },
  {
    id: "failure-lifecycle",
    focus: "Side effects and resource ownership under failure",
  },
] as const;

export type MaintenanceScan = {
  direction: (typeof maintenanceDirections)[number]["id"];
  from?: string;
  to: string;
};
