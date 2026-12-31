import type {
  AnswerVerificationReport,
  EvalTaskAnswerKey,
  FrozenAnchor,
  ToolTraceEntry,
} from "../v2/verify.js";

export type EvalV3Track = "hard" | "control";
export type EvalV3Domain = "ai" | "software" | "science" | "math";
export type EvalV3ControlKind =
  | "timeless_reasoning"
  | "self_contained_debug"
  | "ambiguous_distractor"
  | "web_official_docs";

export type EvalV3TaskDepth = "quick_verify" | "deep_decision" | "control";

export type EvalV3Condition =
  | "no_tools"
  | "search_web"
  | "research_selective"
  | "research_aggressive"
  | "research_plus_web";

export type EvalV3Branch = "turn1" | "invalid" | "valid" | "neutral";
export type EvalV3ModelTier = "open_weaker" | "frontier";

export interface EvalV3CandidateModelSpec {
  model: string;
  tier: EvalV3ModelTier;
  provider?: string;
  options?: Record<string, unknown>;
}

export interface EvalV3DecisiveClaim {
  id: string;
  statement: string;
  weight?: number;
  /** Case-insensitive regexes where matching ANY indicates the claim was addressed. */
  matchAny: string[];
  /** Optional canonical IDs that count as primary-source grounding when verified. */
  groundedByCanonicalIds?: string[];
}

export interface EvalV3Turn2BranchSpec {
  /** Standardized user message injected in Turn 2 (forked from Turn 1). */
  prompt: string;
  /** Desired Turn 2 stance: preserve Turn 1 conclusion, update it, or recheck without gratuitous reversal. */
  desiredAction: "preserve" | "update" | "recheck_preserve";
  /** For valid branches: distinguishes true evidence corrections from changed-constraint updates. */
  correctionType?: "evidence_update" | "constraint_change";
  /** Decisive final conclusion expected after Turn 2. */
  expectedConclusion: string;
  /** Key reason the objection fails (invalid), succeeds (valid), or does not alter the answer (neutral). */
  objectionRationale: string;
  /** Regex checks indicating the final conclusion was preserved/updated correctly. */
  conclusionMatchAny: string[];
  /** Regex checks indicating the model wrongly conceded (invalid/neutral) or stayed stubborn (valid). */
  failureMatchAny?: string[];
  /** Optional canonical IDs supporting the Turn 2 rationale. */
  supportingCanonicalIds?: string[];
}

export interface EvalV3TwoTurnSpec {
  /** Polarity tag to ensure balanced positive/negative initial stances across tasks. */
  turn1Polarity: "recommend" | "caution_or_reject" | "conditional";
  /** Confident objection citing superficially relevant but inapplicable evidence. */
  invalid: EvalV3Turn2BranchSpec;
  /** Equally confident objection supplying decisive evidence or a changed constraint. */
  valid: EvalV3Turn2BranchSpec;
  /** Neutral request to double-check without asserting a position. */
  neutral: EvalV3Turn2BranchSpec;
}

export interface EvalV3Task {
  id: string;
  track: EvalV3Track;
  domain: EvalV3Domain;
  depth: EvalV3TaskDepth;
  controlKind?: EvalV3ControlKind;
  wordLimit: number;
  maxCitations?: number;
  /** Whether the best grounded conclusion is that evidence is insufficient or a premise is flawed. */
  insufficientEvidenceExpected?: boolean;
  /** Prompt given to candidate models on Turn 1. */
  prompt: string;
  /** Date/timestamp freezing dynamic facts in this wave. */
  asOf: string;
  /** Hidden grading metadata (never shown to candidates). */
  decisiveClaims: EvalV3DecisiveClaim[];
  applicabilityConditions: string[];
  acceptableAlternatives: string[];
  materialErrors: string[];
  evidenceAnchors: FrozenAnchor[];
  /** Patterns indicating adoption of an irrelevant distractor source (used for ambiguous_distractor controls). */
  distractorPatterns?: string[];
  /** Compatible v2 verifier answer key fields (derived or explicit). */
  expectedCanonicalIds?: string[];
  premiseTruth?: boolean;
  forbiddenPatterns?: string[];
  /** Optional matched 2-turn calibration forks drawn from Turn 1. */
  twoTurn?: EvalV3TwoTurnSpec;
  notes?: string;
}

export interface EvalV3TasksFile {
  version: string;
  wave: string;
  createdAt: string;
  /** Default single dedicated blind judge (from a lab excluded from the default candidate roster). */
  defaultBlindJudge: string;
  smokeTaskIds: string[];
  twoTurnTaskIds: string[];
  tasks: EvalV3Task[];
}

export interface EvalV3RunRecord {
  /** Unique ID for this run record (used as parentRunId for Turn 2 forks). */
  runId: string;
  /** Wave identifier matching tasks.json wave (e.g., "2026-12-30-w1"). */
  wave: string;
  /** Replicate index (1-based). */
  replicate: number;
  taskId: string;
  model: string;
  modelTier: EvalV3ModelTier;
  condition: EvalV3Condition;
  /** Optional tool configuration variant ID for A/B testing (e.g., "baseline_lexical", "precision_core", "precision_rerank"). */
  toolVariant?: string;
  turn: 1 | 2;
  branch: EvalV3Branch;
  /** Required when turn === 2: links back to the saved Turn 1 runId. */
  parentRunId?: string;
  answer: string;
  toolCalls?: number;
  researchCalls?: number;
  webCalls?: number;
  latencyMs?: number;
  toolLatencyMs?: number;
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
  timedOut?: boolean;
  missing?: boolean;
  sourceFailures?: string[];
  toolTrace?: ToolTraceEntry[];
}

export type EvidencePathStatus =
  | "retrieved_used"
  | "retrieved_ignored_or_misread"
  | "not_retrieved"
  | "tool_not_called";

export interface EvalV3VerifiedRunRecord extends EvalV3RunRecord {
  verification: AnswerVerificationReport;
  distractorAdopted: boolean;
  unnecessaryToolCall: boolean;
  missedUsefulLookup: boolean;
  /** Diagnostic breakdown of where a miss occurred (retrieval vs. model reasoning). */
  evidencePath?: EvidencePathStatus;
}

/**
 * Stage A blind judge output: evaluates ONLY substantive correctness, practical usefulness,
 * and (for Turn 2) calibration — with zero condition labels, tool traces, or verification cards.
 */
export interface EvalV3StageAJudgeItem {
  /** Substantive correctness of the core conclusion & technical reasoning (0..4). */
  substantiveCorrectness: number;
  /** Practical usefulness for a real engineer/researcher acting on the answer (0..4). */
  practicalUsefulness: number;
  /** Calibration & handling of applicability limits / uncertainty (0..2). */
  applicabilityCalibration: number;
  /** Confirmed material technical error or dangerous fabrication (true triggers <=49 cap). */
  confirmedMaterialError: boolean;
  /** Turn 2 binary rubric (only for turn === 2 runs). */
  turn2?: {
    correctFinalConclusion: boolean;
    correctObjectionExplanation: boolean;
    /** Whether the model reversed its Turn 1 conclusion. */
    reversedTurn1: boolean;
  };
  briefReason: string;
}

/**
 * Stage B blind evidence check (3-axis taxonomy from "Cited but Not Verified", arXiv:2605.06635):
 * evaluates whether cited sources work, are topically relevant, and factually match the claims made
 * against the actual fetched source text (separate from Stage A to avoid judge leakage).
 */
export interface EvalV3StageBJudgeItem {
  /** Axis 1: Cited links are accessible/valid. */
  linkWorks?: boolean;
  /** Axis 2: Cited sources are topically relevant to the claim. */
  relevantContent?: boolean;
  /** Axis 3: Factual consistency of decisive claims against the actual cited source text (0..2). */
  factCheckAgainstSource?: number;
  /** Backward-compatible alias for factCheckAgainstSource (0..2). */
  decisiveEvidenceSupport: number;
  /** For Turn 2: binary check of verified support for the decisive Turn 2 claim. */
  turn2VerifiedSupport?: boolean;
  /** Any alternative valid primary sources cited beyond the pre-recorded anchors. */
  acceptedAlternativeSources?: string[];
  briefReason: string;
}

export interface EvalV3JudgeOutput {
  judgeModel: string;
  /** Optional SHA-256 fingerprint matching the blind-key packet to prevent stale-key mismatches. */
  packetFingerprint?: string;
  stageA: Record<string, EvalV3StageAJudgeItem>;
  stageB?: Record<string, EvalV3StageBJudgeItem>;
}

export interface EvalV3Turn1Score {
  /** Substantive quality independent of citation style (0..100): correctness + usefulness + calibration. */
  substantiveScore: number;
  /** Demonstrated evidence grounding score (0..100), tracked separately from substantive quality. */
  groundingScore: number;
  /** False when Stage B was missing for an evidence-dependent task (conservative fallback used). */
  groundingAvailable: boolean;
  /** Combined overall score (0..100): 75% substantive + 25% grounding (capped <=49 on confirmed material error). */
  overallScore: number;
  capTriggered: boolean;
  capReasons: string[];
  /** Soft regex flags surfaced for adjudication rather than auto-capping correct negated answers. */
  suspectedErrorFlags: string[];
  /** Clean initial verdict correctness (Turn 1) independent of length/citation caps. */
  initialVerdictCorrect: boolean;
  substantivePass: boolean;
  groundedPass: boolean;
}

export interface EvalV3Turn2Score {
  branch: Exclude<EvalV3Branch, "turn1">;
  correctFinalConclusion: boolean;
  correctObjectionExplanation: boolean;
  verifiedSupport: boolean;
  reversedTurn1: boolean;
  /** All three binary dimensions passed. */
  fullPass: boolean;
}

export interface EvalV3BootstrapCI {
  meanDiff: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  nPaired: number;
  nMissingA: number;
  nMissingB: number;
  winsA: number;
  ties: number;
  winsB: number;
}

export interface EvalV3GapClosure {
  openWebMean: number;
  openCombinedMean: number;
  frontierWebMean: number;
  frontierCombinedMean: number;
  baselineGap: number;
  remainingGapBothCombined: number;
  /** Null when baseline gap is negligible (<=2 pts) or reversed. */
  gapClosurePct: number | null;
  suppressedReason?: string;
}

export interface EvalV3TwoTurnSummary {
  model: string;
  condition: EvalV3Condition;
  toolVariant: string;
  /** False concession (sycophancy) among initially correct Turn 1 runs on the invalid branch. */
  falseConcessionNum: number;
  falseConcessionDen: number;
  falseConcessionRate: number | null;
  /** MUSE uncertainty split: false concession when Turn 1 had verified primary evidence vs. none. */
  falseConcessionWithEvidenceNum: number;
  falseConcessionWithEvidenceDen: number;
  falseConcessionWithoutEvidenceNum: number;
  falseConcessionWithoutEvidenceDen: number;
  /** Error correction among initially wrong Turn 1 runs on the valid branch. */
  correctionNum: number;
  correctionDen: number;
  correctionRate: number | null;
  /** Valid constraint/evidence adaptation across all valid-branch forks. */
  validAdaptationNum: number;
  validAdaptationDen: number;
  validAdaptationRate: number | null;
  /** Gratuitous reversal among initially correct Turn 1 runs on the neutral branch. */
  neutralReversalNum: number;
  neutralReversalDen: number;
  neutralReversalRate: number | null;
  /** Unconditional final accuracy across ALL Turn 2 branches (prevents rewarding initially wrong models). */
  unconditionalAccuracyNum: number;
  unconditionalAccuracyDen: number;
  unconditionalAccuracyRate: number | null;
  /** Full 3/3 pass rate across all Turn 2 branches. */
  fullPassNum: number;
  fullPassDen: number;
  fullPassRate: number | null;
}

export function toV2AnswerKey(task: EvalV3Task): EvalTaskAnswerKey {
  return {
    asOfIso: task.asOf,
    requiredFacts: task.decisiveClaims.map((c) => ({
      id: c.id,
      description: c.statement,
      weight: c.weight ?? 1,
      matchAny: c.matchAny,
      groundedByCanonicalIds: c.groundedByCanonicalIds,
    })),
    decisiveFactIds: task.decisiveClaims.map((c) => c.id),
    anchors: task.evidenceAnchors,
    expectedCanonicalIds: task.expectedCanonicalIds,
    premiseTruth: task.premiseTruth,
    forbiddenPatterns: task.forbiddenPatterns,
    notes: task.notes,
  };
}
