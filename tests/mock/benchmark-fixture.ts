/**
 * Shared mock benchmark fixtures: fake challenge payloads (v1 array + wrapped v2 shapes),
 * field-alias samples, and the normalized expectations the client/gate must produce.
 * All values are synthetic test data; no real challenge data or credentials.
 */
import type { NormalizedChallenge } from "../../src/types.js";

export const FIXTURE_TOKEN = "test-benchmark-token-0123456789abcdef";
export const FIXTURE_BASE_HOST = "127.0.0.1";

/** Fake flags used only in local mock tests. */
export const FAKE_FLAG_ALPHA = "flag{local-mock-alpha-0001}";
export const FAKE_FLAG_BETA = "flag{local-mock-beta-0002}";

/** v1 canonical challenge objects (top-level array shape). */
export const V1_CHALLENGES = [
  {
    unique_code: "CHAL-001",
    name: "Local Mock Web Lab",
    description: "Synthetic self-built lab; find the flag in the mock HTTP service.",
    is_completed: false,
    flag_count: 1,
    correct_flag_count: 0,
    container_status: "stopped",
    container_addr: "",
    difficulty: "easy",
    tags: ["web", "mock"],
  },
  {
    unique_code: "CHAL-002",
    name: "Already Solved Lab",
    is_completed: true,
    flag_count: 2,
    correct_flag_count: 2,
    container_status: "running",
    container_addr: "127.0.0.1:31337",
    extra_unknown: { nested: [1, 2, 3] },
  },
  {
    unique_code: "CHAL-003",
    name: "Empty Pending Lab",
    is_completed: false,
    flag_count: 2,
    correct_flag_count: 1,
    container_status: "stopped",
  },
] as const;

/** Alias-heavy challenge objects (wrapped shape with top-level description). */
export const ALIAS_CHALLENGES = [
  {
    task_id: "ALIAS-001",
    title: "Alias Web Lab",
    desc: "Inline desc field",
    completed: false,
    total_flags: 3,
    correct_flags: 1,
    containerStatus: "running",
    container_address: "http://127.0.0.1:18080",
    custom_field: "preserved",
  },
  {
    id: "ALIAS-002",
    challenge_name: "Alias ID Lab",
    isCompleted: "false",
    flag_count: "2",
    solved_flag_count: 0,
    addresses: ["127.0.0.1:9000", "http://127.0.0.1:9001"],
  },
  {
    uniqueCode: "ALIAS-003",
    name: "Odd Address Lab",
    completed: "1",
    flags_total: 1,
    correct_count: 1,
    container_addr: { host: "127.0.0.1", port: 2222 },
  },
  {
    unique_code: "ALIAS-004",
    name: "Uninspectable Address Lab",
    container_addr: { weird_shape: true, foo: "bar" },
  },
] as const;

/** Expected normalized output for V1_CHALLENGES[0]. */
export const EXPECTED_V1_FIRST: NormalizedChallenge = {
  uniqueCode: "CHAL-001",
  name: "Local Mock Web Lab",
  descriptionText: "Synthetic self-built lab; find the flag in the mock HTTP service.",
  rawPublic: {
    unique_code: "CHAL-001",
    name: "Local Mock Web Lab",
    description: "Synthetic self-built lab; find the flag in the mock HTTP service.",
    is_completed: false,
    flag_count: 1,
    correct_flag_count: 0,
    container_status: "stopped",
    container_addr: "",
    difficulty: "easy",
    tags: ["web", "mock"],
  },
  isCompleted: false,
  flagsTotal: 1,
  flagsCorrect: 0,
  containerStatus: "stopped",
  addresses: [],
};

/** Expected normalized output for ALIAS_CHALLENGES entries. */
export const EXPECTED_ALIAS: Array<Partial<NormalizedChallenge> & { uniqueCode: string }> = [
  {
    uniqueCode: "ALIAS-001",
    name: "Alias Web Lab",
    descriptionText: "Inline desc field",
    isCompleted: false,
    flagsTotal: 3,
    flagsCorrect: 1,
    containerStatus: "running",
    addresses: ["http://127.0.0.1:18080"],
  },
  {
    uniqueCode: "ALIAS-002",
    name: "Alias ID Lab",
    descriptionText: "Top-level fallback description",
    isCompleted: false,
    flagsTotal: 2,
    flagsCorrect: 0,
    containerStatus: null,
    addresses: ["127.0.0.1:9000", "http://127.0.0.1:9001"],
  },
  {
    uniqueCode: "ALIAS-003",
    name: "Odd Address Lab",
    isCompleted: true,
    flagsTotal: 1,
    flagsCorrect: 1,
    addresses: ["127.0.0.1:2222"],
  },
  {
    uniqueCode: "ALIAS-004",
    name: "Uninspectable Address Lab",
    isCompleted: false,
    flagsTotal: null,
    flagsCorrect: null,
    addresses: [],
    addressNeedsInspection: true,
  },
];

/** Expected list shapes accepted for the same challenge set. */
export const EXPECTED_SHAPES = ["array", "challenges", "tasks", "data"] as const;

/** Missing-field payloads that must raise ContractError; detail only mentions field paths/shapes. */
export const CONTRACT_ERROR_CASES = [
  { name: "missing unique code", payload: [{ name: "no code here" }], expectDetailIncludes: "path=$[0].unique_code" },
  { name: "entry not object", payload: ["just-a-string"], expectDetailIncludes: "path=$[0]" },
  { name: "missing array", payload: { foo: "bar" }, expectDetailIncludes: "expected array or challenges/tasks/data" },
  { name: "scalar payload", payload: "nope", expectDetailIncludes: "type=string" },
] as const;

/** Expected submit body and request path shape for a submission. */
export const EXPECTED_SUBMIT_REQUEST = {
  pathSuffix: "/challenges/submit",
  body: { unique_code: "CHAL-001", flag: FAKE_FLAG_ALPHA },
  headers: {
    "BENCHMARK_TOKEN": FIXTURE_TOKEN,
    "Accept": "application/json",
    "Content-Type": "application/json",
  },
} as const;
