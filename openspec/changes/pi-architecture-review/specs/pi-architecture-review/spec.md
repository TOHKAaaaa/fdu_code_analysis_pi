## ADDED Requirements

### Requirement: Explicit review target
The Pi integration MUST identify the repository and exact base and head commits for every review. It MUST NOT silently infer a merge-request base from an arbitrary merge parent.

#### Scenario: Review a single-parent commit
- **WHEN** the user runs an architecture review for a single-parent commit without a base
- **THEN** the integration resolves the parent and head to full commit identifiers and displays both before presenting findings

#### Scenario: Review a merge commit
- **WHEN** the requested head has multiple parents and no comparison base or parent strategy is supplied
- **THEN** the review stops with an actionable request for an explicit base or parent strategy

### Requirement: Review requires prepared analysis data
The Pi integration MUST verify that the required spatial snapshots and historical data for the exact repository, commits, and analysis configuration have been prepared before starting a review. The review path MUST NOT silently start live parsing, indexing, or historical ingestion.

#### Scenario: Required data is ready
- **WHEN** both backends report compatible prepared data for the requested refs and configuration
- **THEN** Pi starts the review query and records the preparation identities in the result

#### Scenario: Required data is missing or stale
- **WHEN** a required snapshot or history range is absent, incomplete, or has a mismatched configuration fingerprint
- **THEN** Pi returns a `not_ready` preflight result naming the missing preparation work and does not report an empty successful review

#### Scenario: User explicitly prepares data
- **WHEN** an operator invokes the separate preparation workflow
- **THEN** the workflow starts or reuses ingestion jobs and reports their status independently from an architecture review

### Requirement: Readiness can be checked without ingestion
The Pi integration MUST expose a read-only readiness check for the requested repository, base/head commits, and analysis configuration. It MUST NOT start parsing, indexing, or historical ingestion.

#### Scenario: Readiness check finds missing data
- **WHEN** the user or agent checks readiness and one backend lacks a required prepared record
- **THEN** Pi returns `not_ready` with the missing backend, commit scope, and preparation guidance without starting an ingestion job

#### Scenario: Readiness check finds compatible data
- **WHEN** all required records match the exact repository, commits, and configuration fingerprints
- **THEN** Pi returns the manifest identity and coverage needed for a review

### Requirement: User-controlled review entry
The Pi integration MUST expose a direct user command and a schema-validated LLM tool for starting an architecture review. Starting a potentially expensive analysis MUST require an explicit command or tool invocation.

#### Scenario: Start review from the command
- **WHEN** the user invokes the architecture review command with valid refs
- **THEN** the integration starts one review for the current trusted repository and reports progress and the resolved refs

#### Scenario: Start review from the agent
- **WHEN** the model invokes the review tool with schema-valid refs
- **THEN** the integration invokes the same review workflow and returns a structured result

### Requirement: Cancellation and failure visibility
The Pi integration MUST pass cancellation and time limits to the analyzer and MUST distinguish a completed, partial, failed, or cancelled run.

#### Scenario: Analysis is cancelled
- **WHEN** the active review receives an abort signal
- **THEN** the integration stops the adapter process or request, preserves the cancellation outcome, and does not describe the unfinished result as complete

#### Scenario: Analyzer fails
- **WHEN** the analyzer exits unsuccessfully or returns an invalid response
- **THEN** Pi reports the failed stage and diagnostic summary without converting the failure into an empty finding list

### Requirement: Evidence-grounded report
The Skill and tool output MUST make the agent distinguish confirmed rule violations, risk candidates, observed facts, and unknown or incomplete evidence. Each reported finding MUST cite its rule, source evidence, and relevant analysis coverage.

#### Scenario: A rule violation has complete evidence
- **WHEN** a changed relation violates an applicable explicit rule and the relevant analysis is complete
- **THEN** the report identifies the rule version, dependency or impact path, source locations, and the commits examined

#### Scenario: Historical signal without a violated rule
- **WHEN** history contains an unusual relation pattern but no applicable rule violation is established
- **THEN** the report classifies it as a risk candidate and does not state that an architecture violation is confirmed

#### Scenario: Relevant evidence is unknown
- **WHEN** identity alignment, parsing, history coverage, or a query budget leaves relevant evidence unresolved
- **THEN** the report names the unknown boundary and does not treat missing evidence as proof that no violation exists

### Requirement: Bounded and inspectable result
The integration MUST return a bounded summary with stable finding identifiers and a way to retrieve the evidence for an individual finding. It MUST retain exact repository, commit, analyzer, protocol, and rule-set identities with the review result.

#### Scenario: Review has many findings
- **WHEN** the result exceeds the configured summary bound
- **THEN** Pi returns a concise summary and finding identifiers that can be used to retrieve additional evidence

#### Scenario: Finding evidence is requested
- **WHEN** the user or model requests an existing finding by review and finding identifier
- **THEN** Pi returns the associated source locations, paths, matching rationale, rule source, and coverage limitations
