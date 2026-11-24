import React, { useCallback, useEffect, useState } from 'react';
import { invoke } from '@forge/bridge';
import ForgeReconciler, {
  Button,
  Form,
  Heading,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  Textfield,
} from '@forge/react';

/**
 * The repository governance settings page.
 *
 * Everything here is presentation. It holds no authority: every action is a resolver call that
 * re-derives the repository from the invocation context, and the page believes only what comes back.
 * The one state it owns alone is VALIDATING, because "a request is in flight" is not something the
 * server can report about itself.
 *
 * Status is never colour-only: each Lozenge carries a word, and each state has a sentence under it.
 */

const STATUS = {
  NOT_CONFIGURED: { text: 'Not configured', appearance: 'default' },
  CONFIGURED: { text: 'Saved — unverified', appearance: 'inprogress' },
  VALIDATING: { text: 'Validating', appearance: 'inprogress' },
  READY: { text: 'Ready', appearance: 'success' },
  INVALID: { text: 'Invalid', appearance: 'removed' },
  INCOMPLETE: { text: 'Incomplete', appearance: 'moved' },
  AUTHORIZATION_DENIED: { text: 'Not permitted', appearance: 'removed' },
};

const heading = 'Repository governance';
const label = { fontWeight: 'bold' };

const AdminPage = () => {
  const [readiness, setReadiness] = useState(null);
  const [state, setState] = useState('VALIDATING');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [issueKey, setIssueKey] = useState('');
  const [pageId, setPageId] = useState('');
  const [savedMapping, setSavedMapping] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await invoke('getConfiguration');
      setReadiness(result);
      setState(result.state);
      if (result.mapping) {
        setIssueKey(result.mapping.issueKey);
        setPageId(result.mapping.pageId);
      }
      setSavedMapping(result.mapping ?? null);
    } catch (caught) {
      // A resolver failure is not a readiness verdict. Saying so keeps a broken deployment from
      // reading as "not configured".
      setError(caught instanceof Error ? caught.message : 'The configuration could not be loaded.');
      setState(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const run = async (action, payload) => {
    setBusy(true);
    setError(null);
    setState('VALIDATING');
    try {
      const result = await invoke(action, payload);
      // saveConfiguration answers { saved, readiness }; both other actions answer a readiness directly.
      const next = result && result.readiness ? result.readiness : result;
      setReadiness(next);
      setState(next.state);
      if (result && result.saved === true && next.mapping) {
        setIssueKey(next.mapping.issueKey);
        setPageId(next.mapping.pageId);
        setSavedMapping(next.mapping);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'The request could not be completed.');
      setState(null);
    } finally {
      setBusy(false);
    }
  };

  const proposed = () => ({ issueKey: issueKey.trim(), pageId: pageId.trim() });
  const denied = state === 'AUTHORIZATION_DENIED';
  // The verdict is about the values the server actually read. If the fields have moved since then,
  // saying "Ready" would describe fields that were never checked.
  const dirty = readiness?.mapping
    ? issueKey.trim() !== readiness.mapping.issueKey || pageId.trim() !== readiness.mapping.pageId
    : false;
  // A validation that has not been saved changes nothing about enforcement: the gate still reads the
  // saved mapping. READY is accurate for the proposed values and misleading about what is in force.
  const unsaved =
    state === 'READY' &&
    readiness?.mapping !== undefined &&
    readiness.mapping !== null &&
    (savedMapping === null ||
      savedMapping.issueKey !== readiness.mapping.issueKey ||
      savedMapping.pageId !== readiness.mapping.pageId);
  const status = dirty
    ? { text: 'Unverified changes', appearance: 'inprogress' }
    : state === null
      ? null
      : STATUS[state];

  const submit = (action) => async () => {
    await run(action, proposed());
    return false;
  };

  return (
    <Stack space="space.300">
      <Heading as="h1">{heading}</Heading>

      <Text>
        Governance is enforced by this app on every merge. A mapping only blocks or passes merges once the
        policy it points at has been verified: a saved mapping is not a verified policy.
      </Text>

      {loading ? (
        <Spinner label="Loading the repository configuration" />
      ) : (
        <Stack space="space.200">
          <Text>
            <Text as="span" style={label}>
              Repository:{' '}
            </Text>
            {readiness && readiness.repository
              ? `${readiness.repository.workspaceUuid} / ${readiness.repository.repositoryUuid}`
              : 'not supplied by the request'}
          </Text>

          <Stack space="space.100">
            <Text>
              <Text as="span" style={label}>
                Policy status:{' '}
              </Text>
              {status ? <Lozenge appearance={status.appearance}>{status.text}</Lozenge> : 'Unknown'}
            </Text>
            {dirty ? (
              <Text>
                These fields differ from the last verified values. Validate them before saving; Save
                re-validates before writing.
              </Text>
            ) : readiness && readiness.detail ? (
              <Text>{readiness.detail}</Text>
            ) : null}
          </Stack>

          {error ? (
            <SectionMessage appearance="error" title="The configuration service did not answer">
              <Text>{error}</Text>
              <Text>
                This is not a policy result. Nothing has been validated or saved by this request.
              </Text>
            </SectionMessage>
          ) : null}

          {denied ? (
            <SectionMessage appearance="warning" title="You cannot change this repository's governance">
              <Text>
                Saving requires administration of this repository, checked by the app itself and not by this
                page. If you administer this repository and still see this, the app has not been granted the
                access it needs — an administrator of the app installation can check that.
              </Text>
            </SectionMessage>
          ) : null}

          {savedMapping && state !== 'NOT_CONFIGURED' ? (
            <Text>
              Saved mapping: {savedMapping.issueKey} / Confluence page {savedMapping.pageId}.
            </Text>
          ) : null}

          {unsaved ? (
            <SectionMessage appearance="info" title="Validated, not saved">
              <Text>
                Enforcement still uses the saved mapping (or stays blocked if there is none). Choose
                Save mapping to apply these validated values.
              </Text>
            </SectionMessage>
          ) : null}

          {readiness && readiness.policy ? (
            <Stack space="space.050">
              <Text as="strong">Verified policy</Text>
              <Text>
                Contract {readiness.policy.contractId}; {readiness.policy.ruleCount} rule
                {readiness.policy.ruleCount === 1 ? '' : 's'} ({readiness.policy.tierACount} blocking,{' '}
                {readiness.policy.tierBCount} advisory), page property version{' '}
                {readiness.policy.pageVersion}, expires {readiness.policy.expiresAt}.
              </Text>
            </Stack>
          ) : null}

          {readiness && readiness.state === 'NOT_CONFIGURED' ? (
            <SectionMessage appearance="info" title="No governance mapping">
              <Text>
                Until a mapping is saved and verified, merges into this repository are blocked. Add the Jira
                issue key of the change contract and the Confluence page ID holding the approved rules.
              </Text>
            </SectionMessage>
          ) : null}

          <Form onSubmit={submit('saveConfiguration')}>
            <Stack space="space.200">
              <Textfield
                name="issueKey"
                label="Jira change contract issue key"
                description="The issue whose contract authorises this repository's governance, for example GOV-7."
                placeholder="GOV-7"
                value={issueKey}
                onChange={(event) => setIssueKey(event.target.value)}
                isRequired
                isDisabled={busy || denied}
              />
              <Textfield
                name="pageId"
                label="Confluence rules page ID"
                description="The numeric ID of the ADR page holding the approved rules property. The contract names one too; a mismatch is reported, not silently applied."
                placeholder="524291"
                value={pageId}
                onChange={(event) => setPageId(event.target.value)}
                isRequired
                isDisabled={busy || denied}
              />
              <Stack space="space.100">
                <Button appearance="primary" type="submit" isDisabled={busy || denied}>
                  {busy ? 'Saving…' : 'Save mapping'}
                </Button>
                <Button
                  appearance="subtle"
                  onClick={() => run('validateConfiguration', proposed())}
                  isDisabled={busy || denied}
                  type="button"
                >
                  Validate without saving
                </Button>
                <Text>
                  Validating reads the Jira contract, its approval history and the Confluence rules, and
                  compiles the policy. It changes nothing. Only a mapping that validates can be saved.
                </Text>
              </Stack>
            </Stack>
          </Form>
        </Stack>
      )}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <AdminPage />
  </React.StrictMode>,
);
