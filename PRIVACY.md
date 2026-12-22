# SCOPE-SENTINEL Privacy Policy

Last updated: December 22, 2026

## 1. Overview

SCOPE-SENTINEL is an Atlassian Forge application that provides governance and evidence verification for Bitbucket pull requests.

This policy describes the information processed by the application and its separately operated signing utility.

## 2. Information Processed

Depending on configuration and use, SCOPE-SENTINEL may process:

- Atlassian account identifiers for administrators and authorized approvers.
- Bitbucket workspace, repository and pull-request identifiers.
- Source and destination commit identifiers.
- Governance configuration and policy information.
- Approval metadata, signatures, expiry information and revocation records.
- Jira issue identifiers and relevant approval evidence.
- Confluence page and property references and relevant governance evidence.
- Technical records required to evaluate and verify governance decisions.

## 3. Purpose of Processing

This information is processed to:

- Attribute approvals to authorized Atlassian accounts.
- Verify governance attestations and approval provenance.
- Bind evidence to the relevant workspace, repository, pull request and source revision.
- Evaluate governance policies and change contracts.
- Maintain approval and revocation records.
- Detect invalid, expired, incomplete or corrupted evidence.

## 4. Storage and Signing

Governance configuration and evidence records are stored using Atlassian Forge app storage.

A separately operated signing utility retrieves configured evidence from Jira and Confluence and generates Ed25519-signed attestations.

The signing utility uses a private signing key maintained outside the Forge application. The Forge application verifies attestations using configured trusted public keys.

## 5. Services and Data Sharing

The application integrates with Atlassian Forge and Bitbucket. Jira and Confluence are used as governance evidence sources by the separately operated signing utility.

Information is processed through the relevant Atlassian services and APIs required for configured application functionality.

The project does not include advertising or sale of personal information as an application feature.

## 6. Retention

Governance records may remain in Forge app storage for as long as they are required for governance and verification purposes.

This project does not currently promise a fixed automatic deletion period for all stored governance records. Administrators should assess their organization's retention requirements before using the application with production information.

## 7. Security

SCOPE-SENTINEL uses cryptographic signatures, trusted public-key verification, evidence integrity checks, expiry validation and revocation checks.

These controls are designed to protect governance evidence against unauthorized modification and misuse. They do not guarantee absolute security.

The private signing key is intended to remain outside the Forge application and must be protected by its operator.

## 8. User and Administrator Requests

Questions or requests concerning information processed by an installation should be directed to the relevant Atlassian site administrator or application operator.

Requests concerning the project itself can be submitted through the public repository support page below.

## 9. Contact

For questions about this policy or SCOPE-SENTINEL, contact the project maintainer through:

https://github.com/vishwanshurajofficial-create/SCOPE-SENTINEL/issues
