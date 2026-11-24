## ADDED Requirements

### Requirement: Prepared data is versioned by exact inputs
Each spatial or historical ingestion result MUST be associated with an exact repository identity, commit or commit range, backend and analyzer version, analysis configuration, and ingestion status. A query MUST NOT treat data as ready based only on a branch name or repository name.

#### Scenario: Ingestion completes for requested commits
- **WHEN** a backend finishes preparing the requested commit scope and configuration
- **THEN** it returns a durable preparation identity and a status that the review adapter can verify

#### Scenario: Ingestion is partial or failed
- **WHEN** a preparation job has missing commits, parse failures, or an unsuccessful terminal status
- **THEN** it reports partial or failed coverage with the affected commits and diagnostics

### Requirement: Review queries do not assume live analysis
The review adapter MUST query prepared snapshots and history. Data ingestion MUST be a separate explicit operation, and a missing preparation record MUST result in `not_ready` rather than an implicit live analysis attempt.

#### Scenario: Review data is prepared
- **WHEN** the readiness manifest matches the requested base/head and analyzer configuration
- **THEN** the review query uses those prepared records and includes their identifiers in provenance

#### Scenario: Review data is not prepared
- **WHEN** the manifest lacks either spatial snapshot or required history coverage
- **THEN** the adapter returns `not_ready` and identifies the backend, commits, or configuration that must be prepared

### Requirement: Preparation readiness is inspectable
The preparation workflow MUST expose a status for each backend and commit scope, including queued/running and terminal states. The combined readiness result MUST distinguish ready, partial, failed, and not ready.

#### Scenario: One backend finishes first
- **WHEN** spatial indexing is complete but historical ingestion is still running
- **THEN** the combined status remains not ready and identifies the unfinished backend

#### Scenario: All required records are available
- **WHEN** both backends report compatible complete records for the requested scope
- **THEN** the combined status is ready and includes the fingerprints used for comparison

### Requirement: Versioned review envelope
The analyzer MUST return a versioned JSON envelope containing the repository identity, exact base and head commit IDs, analyzer and rule-set versions, review ID, outcome, findings, evidence references, coverage, and diagnostics.

#### Scenario: Compatible response
- **WHEN** Pi receives a supported protocol version with all required fields
- **THEN** Pi validates the response and associates all findings with the envelope's repository, refs, analyzer, and rule-set identities

#### Scenario: Unsupported or malformed response
- **WHEN** the protocol version is unsupported or required fields are missing or invalid
- **THEN** Pi rejects the response as a protocol error and does not present it as a valid review

### Requirement: Separate facts, candidates, violations, and unknowns
The contract MUST represent observed facts, risk candidates, explicit rule violations, and unknown or incomplete evidence as distinct tagged states. A confidence or similarity score MUST NOT be represented as a calibrated probability unless it has been independently calibrated.

#### Scenario: Confirmed dependency change
- **WHEN** both snapshots have comparable analysis coverage and the endpoint identities are confirmed
- **THEN** the contract may represent the relation change as confirmed and retain its supporting source locations

#### Scenario: Unresolved identity or coverage
- **WHEN** entity alignment conflicts or relevant analysis coverage is incomplete
- **THEN** the contract represents the change candidate as unresolved or unknown rather than as a confirmed edge addition or removal

### Requirement: Three-valued historical relation evidence
Historical queries MUST distinguish an observed relation, a relation not observed in a complete declared search scope, and an unknown result caused by missing coverage, failures, ambiguity, or truncation.

#### Scenario: Complete search finds no relation
- **WHEN** the declared historical scope was scanned successfully and contains no matching relation
- **THEN** the result states not observed and records the searched commits and scope

#### Scenario: Search is incomplete
- **WHEN** a commit is missing, a scan failed, identity alignment is ambiguous, or a budget stopped the query
- **THEN** the result states unknown and records the reason and unsearched boundary

### Requirement: Provenance and reproducibility
Every finding MUST be traceable to exact commits, analysis configuration, source locations, evidence producers, applicable rule version, and any identity-matching rationale. Cache reuse MUST include these identities and MUST NOT rely only on a branch name.

#### Scenario: Cache lookup
- **WHEN** the analyzer reuses a stored snapshot or review component
- **THEN** it verifies repository, commit, analyzer, configuration, and rule-set identities before reuse

#### Scenario: Reproduce a finding
- **WHEN** an investigator reruns a review using the recorded inputs and versions
- **THEN** the analyzer can identify the same input scope and explain any output difference caused by changed versions or configuration

### Requirement: Explicit merge comparison semantics
The analyzer MUST record which base/head pair or parent strategy was used. It MUST NOT merge evidence from multiple parents into a single comparison without preserving per-parent provenance.

#### Scenario: Per-parent merge analysis
- **WHEN** a merge commit is analyzed against more than one parent
- **THEN** each comparison retains its own parent ID and findings identify the comparison that produced them

### Requirement: Partial outcomes preserve usable evidence
The analyzer MUST be able to return partial results with stage-level diagnostics, actual coverage, truncation reasons, and failed components. A partial result MUST NOT be encoded as a successful empty result.

#### Scenario: Spatial analysis succeeds but history is unavailable
- **WHEN** dependency analysis completes but historical data cannot be queried
- **THEN** the result preserves spatial facts, marks history unknown, and sets the overall outcome to partial

#### Scenario: Propagation budget is reached
- **WHEN** impact traversal reaches a configured node, edge, depth, or time budget
- **THEN** the result records the reached budget, visited scope, and remaining boundary
